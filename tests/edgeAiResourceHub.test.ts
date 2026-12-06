/**
 * @file tests/edgeAiResourceHub.test.ts
 * 文件职责：验证端侧 AI 资源中心编排服务、受信任后台 handler、Offscreen 路由及各本地引擎新增的取消、配额与按资产清理能力。
 * 主要内容：覆盖 createEdgeAiResourceHub、createEdgeAiHubOffscreenAdapters、createEdgeAiHubBackgroundHandlers、createEdgeAiRoutes、cancelLocalTtsModelPrepare、cancelVideoAiModelPrepare、removeMangaModelAsset 以及三类引擎的 QuotaExceededError 预检。
 * 模块边界：所有网络、缓存与 Offscreen 通道均通过内存替身注入，不依赖真实浏览器或外部下载源。
 */

import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    createBrowserEdgeAiHubHandlers,
    createEdgeAiHubBackgroundHandlers,
    createEdgeAiHubOffscreenAdapters,
} from '@/src/app/background/handlers/edgeAiHub';
import {createOffscreenMessageListener} from '@/src/app/offscreen/messageRouter';
import {createEdgeAiRoutes} from '@/src/app/offscreen/routes/edgeAiRoutes';
import {extensionDomClient} from '@/src/platform/offscreen/extensionClient';
import {
    LOCAL_TTS_DOWNLOAD_ID,
    downloadProgressKey,
    videoModelDownloadId,
} from '@/src/core/download/progress';
import {parseOffscreenRequest} from '@/src/core/messaging/offscreen';
import {
    EDGE_AI_CLEAR_ALL_MESSAGE,
    EDGE_AI_DOWNLOAD_ACTION_MESSAGE,
    EDGE_AI_HUB_SNAPSHOT_MESSAGE,
    EDGE_AI_MIRROR_PREFERENCE_STORAGE_KEY,
    EDGE_AI_PROBE_MIRRORS_MESSAGE,
    type EdgeHardwareCapabilities,
    type EdgeModelInventoryItem,
} from '@/src/core/edge-ai/types';
import {removeMangaModelAsset as removeManagedMangaModelAsset} from '@/src/features/image-translation/services/mangaOcr';
import {
    MANGA_INPAINT_ASSET,
    MANGA_OCR_ASSETS,
    MANGA_OCR_CACHE,
    MANGA_TEXT_SEGMENTATION_ASSET,
    loadMangaInpaintAsset,
    loadMangaOcrAssets,
    removeMangaModelAsset,
} from '@/src/features/image-translation/services/mangaOcrAssets';
import {
    cacheLocalTtsModelFiles,
    cancelLocalTtsModelPrepare,
} from '@/src/features/local-tts/offscreen/modelCache';
import {prepareLocalTtsModel} from '@/src/features/local-tts/offscreen/tts';
import {cacheVideoAiModelFiles} from '@/src/features/video-subtitle/offscreen/modelCache';
import {
    cancelVideoAiModelPrepare,
    disposeLocalVideoTranscriber,
    prepareLocalVideoTranscriptionModel,
} from '@/src/features/video-subtitle/offscreen/transcription';
import {
    createEdgeAiResourceHub,
    normalizeEdgeMirrorPreferenceRecord,
    type EdgeResourceHubAdapters,
} from '@/src/services/edge-ai/resourceHub';

const SAMPLE_HW: EdgeHardwareCapabilities = {
    webgpu: true,
    webgpuF16: true,
    wasmSimd: true,
    wasmJspi: true,
    wasmMemory64: false,
    sharedArrayBuffer: true,
    hardwareConcurrency: 8,
    deviceMemoryGb: 16,
    recommendedThreads: 4,
    browserTranslationApi: true,
    probedAt: 1000,
};

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

function createHubAdapters(overrides: Partial<EdgeResourceHubAdapters> = {}): EdgeResourceHubAdapters {
    let pref: unknown = {preference: 'auto', customMirrorUrl: ''};
    const items: Record<string, EdgeModelInventoryItem[]> = {
        localTranslation: [{
            id: 'local-translation:fluentread/opus-zh-en',
            engine: 'local-translation',
            modelId: 'fluentread/opus-zh-en',
            label: 'OPUS-MT Chinese / English',
            phase: 'ready',
            downloaded: true,
            downloadedBytes: 239_000_000,
            totalBytes: 239_000_000,
            canPause: true,
            canCancel: false,
            canRemove: true,
        }],
        localOcr: [{
            id: 'local-ocr:ocr',
            engine: 'local-ocr',
            modelId: 'ocr',
            label: 'PaddleOCR v6',
            phase: 'ready',
            downloaded: true,
            downloadedBytes: 31_000_000,
            totalBytes: 31_000_000,
            canPause: false,
            canCancel: false,
            canRemove: true,
        }],
        localTts: [{
            id: 'local-tts:kokoro-v1.1-zh',
            engine: 'local-tts',
            modelId: 'kokoro-v1.1-zh',
            label: 'Kokoro TTS',
            phase: 'downloading',
            downloaded: false,
            downloadedBytes: 10_000_000,
            totalBytes: 343_000_000,
            canPause: false,
            canCancel: true,
            canRemove: true,
            sharedCache: true,
        }],
        localAsr: [{
            id: 'local-asr:small',
            engine: 'local-asr',
            modelId: 'small',
            label: 'Whisper Small',
            phase: 'ready',
            downloaded: true,
            downloadedBytes: 250_000_000,
            totalBytes: 250_000_000,
            canPause: false,
            canCancel: true,
            canRemove: true,
            sharedCache: true,
        }],
        informationHighlight: [{
            id: 'information-highlight:qwen2.5-0.5b',
            engine: 'information-highlight',
            modelId: 'qwen2.5-0.5b',
            label: 'Qwen2.5 0.5B',
            phase: 'idle',
            downloaded: false,
            downloadedBytes: 0,
            totalBytes: 490_000_000,
            canPause: true,
            canCancel: false,
            canRemove: true,
        }],
    };
    return {
        now: () => 5000,
        probeHardware: vi.fn(async () => SAMPLE_HW),
        estimateStorage: vi.fn(async () => ({quota: 2_000_000_000, usage: 600_000_000})),
        probeMirrors: vi.fn(async () => [{
            id: 'hf-mirror' as const,
            origin: 'https://hf-mirror.com',
            reachable: true,
            latencyMs: 32,
            probedAt: 5000,
        }]),
        readMirrorPreference: vi.fn(async () => pref),
        writeMirrorPreference: vi.fn(async (next) => { pref = next; }),
        syncMirrorState: vi.fn(async () => undefined),
        engines: {
            localTranslation: {
                list: vi.fn(async () => items.localTranslation!),
                prepare: vi.fn(async () => undefined),
                pause: vi.fn(async () => undefined),
                remove: vi.fn(async () => { items.localTranslation = []; }),
            },
            localOcr: {
                list: vi.fn(async () => items.localOcr!),
                remove: vi.fn(async () => { items.localOcr = []; }),
            },
            localTts: {
                list: vi.fn(async () => items.localTts!),
                prepare: vi.fn(async () => undefined),
                cancel: vi.fn(async () => undefined),
                remove: vi.fn(async () => { items.localTts = []; }),
            },
            localAsr: {
                list: vi.fn(async () => items.localAsr!),
                prepare: vi.fn(async () => undefined),
                cancel: vi.fn(async () => undefined),
                remove: vi.fn(async () => { throw new Error('busy'); }),
            },
            informationHighlight: {
                list: vi.fn(async () => items.informationHighlight!),
                prepare: vi.fn(async () => undefined),
                pause: vi.fn(async () => undefined),
                remove: vi.fn(async () => { items.informationHighlight = []; }),
            },
        },
        ...overrides,
    };
}

describe('edge AI resource hub service, handlers, routes, and engine gaps', () => {
    it('aggregates 5 engines, probes mirrors, dispatches actions, and safely clears idle models only', async () => {
        expect(normalizeEdgeMirrorPreferenceRecord(null)).toEqual({preference: 'auto', customMirrorUrl: ''});
        expect(normalizeEdgeMirrorPreferenceRecord(['bad'])).toEqual({preference: 'auto', customMirrorUrl: ''});
        expect(normalizeEdgeMirrorPreferenceRecord({preference: 'mirror', customMirrorUrl: 'https://m.test/'})).toEqual({
            preference: 'mirror',
            customMirrorUrl: 'https://m.test',
        });

        const adapters = createHubAdapters();
        const hub = createEdgeAiResourceHub(adapters);

        const snap = await hub.getSnapshot({forceHardwareRefresh: true});
        expect(snap.items).toHaveLength(5);
        expect(snap.storage.edgeUsedBytes).toBe(530_000_000);
        expect(adapters.probeHardware).toHaveBeenCalledWith(true);

        // Mirror probe validates custom mirror and persists preference
        await expect(hub.probeMirrors({customMirrorUrl: 'http://insecure.example'}))
            .rejects.toThrow('INVALID_CUSTOM_MIRROR_URL');
        const probed = await hub.probeMirrors({preference: 'mirror', customMirrorUrl: 'https://fast.mirror.test/'});
        expect(probed.preference).toBe('mirror');
        expect(probed.customMirrorUrl).toBe('https://fast.mirror.test');
        expect(probed.mirrors).toHaveLength(1);
        const clearedCustom = await hub.probeMirrors({customMirrorUrl: '   '});
        expect(clearedCustom.customMirrorUrl).toBe('');

        // Actions across all 5 engines
        await hub.runAction({engine: 'local-translation', modelId: 'fluentread/opus-zh-en', action: 'prepare', preference: 'official'});
        await hub.runAction({engine: 'local-translation', modelId: 'fluentread/opus-zh-en', action: 'pause'});
        await hub.runAction({engine: 'local-translation', modelId: 'fluentread/opus-zh-en', action: 'remove'});
        await expect(hub.runAction({engine: 'local-ocr', modelId: 'ocr', action: 'prepare'}))
            .rejects.toThrow('EDGE_AI_ACTION_UNSUPPORTED');
        await hub.runAction({engine: 'local-ocr', modelId: 'ocr', action: 'remove'});
        await hub.runAction({engine: 'local-tts', modelId: 'kokoro-v1.1-zh', action: 'prepare'});
        await hub.runAction({engine: 'local-tts', modelId: 'kokoro-v1.1-zh', action: 'cancel'});
        await hub.runAction({engine: 'local-tts', modelId: 'kokoro-v1.1-zh', action: 'remove'});
        await hub.runAction({engine: 'local-asr', modelId: 'small', action: 'prepare'});
        await hub.runAction({engine: 'local-asr', modelId: 'small', action: 'cancel'});
        await hub.runAction({engine: 'information-highlight', modelId: 'qwen2.5-0.5b', action: 'prepare'});
        await hub.runAction({engine: 'information-highlight', modelId: 'qwen2.5-0.5b', action: 'pause'});
        await hub.runAction({engine: 'information-highlight', modelId: 'qwen2.5-0.5b', action: 'remove'});

        // Safe clearIdleModels skips active downloading items and failed removals without touching global caches
        const freshAdapters = createHubAdapters();
        const freshHub = createEdgeAiResourceHub(freshAdapters);
        const cleared = await freshHub.clearIdleModels();
        expect(cleared.removed).toEqual(['local-translation:fluentread/opus-zh-en', 'local-ocr:ocr']);
        expect(cleared.skipped).toEqual(['local-tts:kokoro-v1.1-zh', 'local-asr:small']);

        // Single-engine list failure or estimateStorage failure never crashes snapshot
        const faultAdapters = createHubAdapters({
            estimateStorage: async () => { throw new Error('storage unavailable'); },
            engines: {
                ...createHubAdapters().engines,
                localOcr: {
                    list: async () => { throw new Error('offscreen dead'); },
                    remove: async () => undefined,
                },
            },
        });
        const faultHub = createEdgeAiResourceHub(faultAdapters);
        const faultSnap = await faultHub.getSnapshot();
        expect(faultSnap.storage.quotaBytes).toBeNull();
        expect(faultSnap.items.some(item => item.engine === 'local-ocr')).toBe(false);

        // Remove branch for TTS & informationHighlight during clearIdleModels
        const ttsAndHighlightAdapters = createHubAdapters();
        vi.mocked(ttsAndHighlightAdapters.engines.localTts.list).mockResolvedValue([{
            id: 'local-tts:kokoro-v1.1-zh',
            engine: 'local-tts',
            modelId: 'kokoro-v1.1-zh',
            label: 'Kokoro TTS',
            phase: 'ready',
            downloaded: true,
            downloadedBytes: 343_000_000,
            totalBytes: 343_000_000,
            canPause: false,
            canCancel: true,
            canRemove: true,
        }]);
        vi.mocked(ttsAndHighlightAdapters.engines.informationHighlight.list).mockResolvedValue([{
            id: 'information-highlight:qwen2.5-0.5b',
            engine: 'information-highlight',
            modelId: 'qwen2.5-0.5b',
            label: 'Qwen2.5',
            phase: 'ready',
            downloaded: true,
            downloadedBytes: 490_000_000,
            totalBytes: 490_000_000,
            canPause: true,
            canCancel: false,
            canRemove: true,
        }]);
        vi.mocked(ttsAndHighlightAdapters.engines.localAsr.remove).mockResolvedValue(undefined);
        const allCleared = await createEdgeAiResourceHub(ttsAndHighlightAdapters).clearIdleModels();
        expect(allCleared.removed).toContain('local-tts:kokoro-v1.1-zh');
        expect(allCleared.removed).toContain('information-highlight:qwen2.5-0.5b');
        expect(allCleared.removed).toContain('local-asr:small');

        // Default Date.now fallback when adapters.now is omitted
        const defaultNowHub = createEdgeAiResourceHub({...createHubAdapters(), now: undefined});
        expect((await defaultNowHub.getSnapshot()).generatedAt).toBeGreaterThan(0);
    });

    it('enforces trusted extension senders in background handlers and adapts offscreen engine responses', async () => {
        const storageData: Record<string, unknown> = {
            [EDGE_AI_MIRROR_PREFERENCE_STORAGE_KEY]: {preference: 'mirror', customMirrorUrl: 'https://m.example'},
        };
        const offscreenSend = vi.fn(async (message: Record<string, unknown>) => {
            switch (message.type) {
                case 'EDGE_AI_PROBE_HARDWARE':
                    return {success: true, hardware: SAMPLE_HW};
                case 'EDGE_AI_ESTIMATE_STORAGE':
                    return {success: true, estimate: {quota: 1000, usage: 200}};
                case 'LOCAL_TRANSLATION_STATUS':
                    return {
                        success: true,
                        models: [{model: 'fluentread/opus-zh-en', downloaded: true}],
                        tasks: [{
                            model: 'tencent/Hy-MT3-1.8B-GGUF',
                            phase: 'downloading',
                            downloadedBytes: 100,
                            totalBytes: 1000,
                            bytesPerSecond: 50,
                            updatedAt: 123,
                            error: 'network',
                        }],
                    };
                case 'FLUENT_READ_MANGA_MODEL_STATUS_OFFSCREEN':
                    return {
                        success: true,
                        ready: false,
                        inpaintingReady: true,
                        segmentationReady: true,
                        download: {phase: 'downloading', file: 'PP-OCRv6_small_det.onnx', loaded: 500, total: 1000},
                    };
                case 'LOCAL_TTS_STATUS':
                    return {success: true, models: [{model: 'kokoro-v1.1-zh', downloaded: true, downloadSizeMb: 343}]};
                case 'INFORMATION_HIGHLIGHT_STATUS_OFFSCREEN':
                    return {
                        success: true,
                        status: {phase: 'paused', downloaded: false, downloadedBytes: 1024, totalBytes: 4096, errorCode: 'NETWORK'},
                    };
                default:
                    return {success: true};
            }
        });

        const adapters = createEdgeAiHubOffscreenAdapters({
            offscreen: {send: offscreenSend as never},
            storage: {
                get: async (keys) => Array.isArray(keys)
                    ? Object.fromEntries(keys.map(key => [key, storageData[key]]))
                    : {[keys]: storageData[keys]},
                set: async (value) => { Object.assign(storageData, value); },
            },
            probeMirrors: async () => [],
            readVideoCacheState: async () => ({models: ['small'], localModels: ['small'], sharedModels: []}),
            now: () => 2000,
        });
        const hub = createEdgeAiResourceHub(adapters);
        const handlers = createEdgeAiHubBackgroundHandlers({
            hub,
            isTrustedSender: (ctx) => ctx.sender?.id === 'ext-id',
        });
        const byType = new Map(handlers.map(handler => [handler.type, handler]));
        const callHandler = (type: string, message: unknown, sender: {id?: string; url?: string} = {id: 'ext-id'}) =>
            byType.get(type)!.handle(message as never, {sender});

        await expect(callHandler(EDGE_AI_HUB_SNAPSHOT_MESSAGE, {type: EDGE_AI_HUB_SNAPSHOT_MESSAGE}, {id: 'evil'}))
            .rejects.toThrow('EDGE_AI_HUB_UNTRUSTED_SENDER');

        const snapRes = await callHandler(
            EDGE_AI_HUB_SNAPSHOT_MESSAGE,
            {type: EDGE_AI_HUB_SNAPSHOT_MESSAGE, forceHardwareRefresh: true},
        ) as {success: boolean; snapshot: {items: EdgeModelInventoryItem[]}};
        expect(snapRes.success).toBe(true);
        expect(snapRes.snapshot.items.some(item => item.id === 'local-ocr:segmentation')).toBe(true);
        expect(snapRes.snapshot.items.some(item => item.id === 'local-asr:small' && item.downloaded)).toBe(true);

        await callHandler(EDGE_AI_PROBE_MIRRORS_MESSAGE, {
            type: EDGE_AI_PROBE_MIRRORS_MESSAGE,
            preference: 'official',
            customMirrorUrl: 'https://custom.ok',
        });

        await expect(callHandler(EDGE_AI_DOWNLOAD_ACTION_MESSAGE, 'not-an-object')).rejects.toThrow(TypeError);
        await expect(callHandler(EDGE_AI_DOWNLOAD_ACTION_MESSAGE, {engine: 'invalid', modelId: '', action: 'bad'})).rejects.toThrow(TypeError);
        await expect(callHandler(EDGE_AI_DOWNLOAD_ACTION_MESSAGE, {engine: 'local-ocr', modelId: 123, action: 'remove'})).rejects.toThrow(TypeError);
        await callHandler(EDGE_AI_PROBE_MIRRORS_MESSAGE, 'non-record');

        await callHandler(EDGE_AI_DOWNLOAD_ACTION_MESSAGE, {engine: 'local-translation', modelId: 'fluentread/opus-zh-en', action: 'prepare', preference: 'mirror', customMirrorUrl: 'https://custom.ok'});
        await callHandler(EDGE_AI_DOWNLOAD_ACTION_MESSAGE, {engine: 'local-translation', modelId: 'fluentread/opus-zh-en', action: 'pause'});
        await callHandler(EDGE_AI_DOWNLOAD_ACTION_MESSAGE, {engine: 'local-translation', modelId: 'fluentread/opus-zh-en', action: 'remove'});
        await callHandler(EDGE_AI_DOWNLOAD_ACTION_MESSAGE, {engine: 'local-ocr', modelId: 'ocr', action: 'remove'});
        await callHandler(EDGE_AI_DOWNLOAD_ACTION_MESSAGE, {engine: 'local-tts', modelId: 'kokoro-v1.1-zh', action: 'prepare'});
        await callHandler(EDGE_AI_DOWNLOAD_ACTION_MESSAGE, {engine: 'local-tts', modelId: 'kokoro-v1.1-zh', action: 'cancel'});
        await callHandler(EDGE_AI_DOWNLOAD_ACTION_MESSAGE, {engine: 'local-tts', modelId: 'kokoro-v1.1-zh', action: 'remove'});
        await callHandler(EDGE_AI_DOWNLOAD_ACTION_MESSAGE, {engine: 'local-asr', modelId: 'small', action: 'prepare'});
        await callHandler(EDGE_AI_DOWNLOAD_ACTION_MESSAGE, {engine: 'local-asr', modelId: 'small', action: 'cancel'});
        await callHandler(EDGE_AI_DOWNLOAD_ACTION_MESSAGE, {engine: 'local-asr', modelId: 'small', action: 'remove'});
        await callHandler(EDGE_AI_DOWNLOAD_ACTION_MESSAGE, {engine: 'information-highlight', modelId: 'qwen2.5-0.5b', action: 'prepare'});
        await callHandler(EDGE_AI_DOWNLOAD_ACTION_MESSAGE, {engine: 'information-highlight', modelId: 'qwen2.5-0.5b', action: 'pause'});
        await callHandler(EDGE_AI_DOWNLOAD_ACTION_MESSAGE, {engine: 'information-highlight', modelId: 'qwen2.5-0.5b', action: 'remove'});

        const clearRes = await callHandler(EDGE_AI_CLEAR_ALL_MESSAGE, {type: EDGE_AI_CLEAR_ALL_MESSAGE}) as {success: boolean};
        expect(clearRes.success).toBe(true);

        // Unsuccessful offscreen responses fall back cleanly or throw descriptive errors
        const failingAdapters = createEdgeAiHubOffscreenAdapters({
            offscreen: {send: (async () => ({success: false, error: 'boom'})) as never},
            storage: {get: async () => ({}), set: async () => undefined},
            probeMirrors: async () => [],
            readVideoCacheState: async () => ({models: [], localModels: [], sharedModels: []}),
            now: () => 3000,
        });
        expect((await failingAdapters.probeHardware()).webgpu).toBe(false);
        expect(await failingAdapters.estimateStorage()).toBeNull();
        expect(await failingAdapters.engines.localTranslation.list()).toEqual([]);
        expect(await failingAdapters.engines.localOcr.list()).toEqual([]);
        expect(await failingAdapters.engines.localTts.list()).toEqual([]);
        expect((await failingAdapters.engines.informationHighlight.list())[0]?.phase).toBe('idle');
        await expect(failingAdapters.engines.localTranslation.prepare('fluentread/opus-zh-en', {preference: 'auto', customMirrorUrl: ''})).rejects.toThrow('boom');
        await expect(failingAdapters.engines.localTranslation.pause('fluentread/opus-zh-en')).rejects.toThrow('boom');
        await expect(failingAdapters.engines.localTranslation.remove('fluentread/opus-zh-en')).rejects.toThrow('boom');
        await expect(failingAdapters.engines.localOcr.remove('ocr')).rejects.toThrow('boom');
        await expect(failingAdapters.engines.localTts.prepare('kokoro-v1.1-zh', {preference: 'auto', customMirrorUrl: ''})).rejects.toThrow('boom');
        await expect(failingAdapters.engines.localTts.remove('kokoro-v1.1-zh')).rejects.toThrow('boom');
        await expect(failingAdapters.engines.localAsr.prepare('small', {preference: 'auto', customMirrorUrl: ''})).rejects.toThrow('boom');
        await expect(failingAdapters.engines.localAsr.remove('small')).rejects.toThrow('boom');
        await expect(failingAdapters.engines.informationHighlight.prepare('qwen2.5-0.5b')).rejects.toThrow('boom');
        await expect(failingAdapters.engines.informationHighlight.pause('qwen2.5-0.5b')).rejects.toThrow('boom');
        await expect(failingAdapters.engines.informationHighlight.remove('qwen2.5-0.5b')).rejects.toThrow('boom');

        // Missing optional fields & fallback error messages & alternate manga/tts/highlight states & active TTS/ASR downloading progress
        vi.stubGlobal('fetch', vi.fn(async () => new Response(null, {status: 200})));
        let mangaStatusToggle = 0;
        let resolveTtsPrepare!: (value: {success: boolean}) => void;
        let resolveAsrPrepare!: (value: {success: boolean}) => void;
        const progressStorage: Record<string, unknown> = {
            [downloadProgressKey(LOCAL_TTS_DOWNLOAD_ID)]: {loaded: 50_000_000, total: 340_000_000},
            [downloadProgressKey(videoModelDownloadId('tiny'))]: {loaded: 12_000_000, total: 0},
            [downloadProgressKey(videoModelDownloadId('base'))]: {loaded: 20_000_000, total: 140_000_000},
        };
        const sparseAdapters = createEdgeAiHubOffscreenAdapters({
            offscreen: {
                send: vi.fn(async (msg: Record<string, unknown>) => {
                    if (msg.type === 'EDGE_AI_SYNC_MIRROR_STATE') throw new Error('offscreen cold');
                    if (msg.type === 'EDGE_AI_ESTIMATE_STORAGE') return {success: true};
                    if (msg.type === 'LOCAL_TRANSLATION_STATUS') return {success: true};
                    if (msg.type === 'LOCAL_TTS_STATUS') return {success: true, models: []};
                    if (msg.type === 'LOCAL_TTS_PREPARE') {
                        return new Promise(resolve => { resolveTtsPrepare = resolve; });
                    }
                    if (msg.type === 'VIDEO_AI_PREPARE') {
                        return new Promise(resolve => { resolveAsrPrepare = resolve; });
                    }
                    if (msg.type === 'INFORMATION_HIGHLIGHT_STATUS_OFFSCREEN') {
                        return {success: true, status: {downloaded: true}};
                    }
                    if (msg.type === 'FLUENT_READ_MANGA_MODEL_STATUS_OFFSCREEN') {
                        mangaStatusToggle += 1;
                        return mangaStatusToggle === 1
                            ? {success: true, ready: true, inpaintingReady: false, download: {file: 'lama-manga-dynamic.onnx'}}
                            : {success: true, ready: false, inpaintingReady: false};
                    }
                    return {success: false};
                }) as never,
            },
            storage: {
                get: async (keys) => Array.isArray(keys)
                    ? Object.fromEntries(keys.map(key => [key, progressStorage[key]]))
                    : {[keys]: progressStorage[keys]},
                set: async (value) => { Object.assign(progressStorage, value); },
            },
            readVideoCacheState: async () => ({models: [], localModels: [], sharedModels: []}),
        });
        await sparseAdapters.syncMirrorState?.({preference: 'mirror', customMirrorUrl: '', probes: []});
        expect(await sparseAdapters.estimateStorage()).toBeNull();
        expect(await sparseAdapters.probeMirrors({})).toHaveLength(3);
        expect(await sparseAdapters.engines.localTranslation.list()).toBeDefined();
        const mangaDownloadingInpaint = await sparseAdapters.engines.localOcr.list();
        expect(mangaDownloadingInpaint.find(i => i.modelId === 'ocr')?.phase).toBe('ready');
        expect(mangaDownloadingInpaint.find(i => i.modelId === 'inpainting')?.phase).toBe('downloading');
        const mangaIdle = await sparseAdapters.engines.localOcr.list();
        expect(mangaIdle.every(i => i.phase === 'idle')).toBe(true);
        // Active progress from storage + in-flight prepare flags report downloading state
        const ttsDownloading = await sparseAdapters.engines.localTts.list();
        expect(ttsDownloading[0]).toMatchObject({phase: 'downloading', downloadedBytes: 50_000_000, totalBytes: 340_000_000});
        const asrDownloading = await sparseAdapters.engines.localAsr.list();
        expect(asrDownloading.find(i => i.modelId === 'tiny')).toMatchObject({phase: 'downloading', downloadedBytes: 12_000_000});
        delete progressStorage[downloadProgressKey(LOCAL_TTS_DOWNLOAD_ID)];
        delete progressStorage[downloadProgressKey(videoModelDownloadId('tiny'))];
        const pendingTts = sparseAdapters.engines.localTts.prepare('kokoro-v1.1-zh', {preference: 'mirror', customMirrorUrl: 'https://custom.mirror.example'});
        const pendingAsr = sparseAdapters.engines.localAsr.prepare('tiny', {preference: 'mirror', customMirrorUrl: 'https://custom.mirror.example'});
        expect((await sparseAdapters.engines.localTts.list())[0]?.phase).toBe('downloading');
        expect((await sparseAdapters.engines.localAsr.list()).find(i => i.modelId === 'tiny')?.phase).toBe('downloading');
        resolveTtsPrepare({success: true});
        resolveAsrPrepare({success: true});
        await pendingTts;
        await pendingAsr;
        const ttsIdle = await sparseAdapters.engines.localTts.list();
        expect(ttsIdle[0]?.phase).toBe('idle');
        const hlReady = await sparseAdapters.engines.informationHighlight.list();
        expect(hlReady[0]?.phase).toBe('ready');
        expect(hlReady[0]?.downloadedBytes).toBeGreaterThan(0);
        await expect(sparseAdapters.engines.localOcr.remove('ocr')).rejects.toThrow('漫画模型移除失败');

        // Production wiring createBrowserEdgeAiHubHandlers verifies options/popup sender & browser.storage.local
        const browserStore: Record<string, unknown> = {};
        vi.stubGlobal('browser', {
            runtime: {
                id: 'ext-prod',
                getURL: (path: string) => `chrome-extension://ext-prod${path}`,
            },
            storage: {
                local: {
                    get: vi.fn(async (keys: string | string[]) => Array.isArray(keys)
                        ? Object.fromEntries(keys.map(key => [key, browserStore[key]]))
                        : {[keys]: browserStore[keys]}),
                    set: vi.fn(async (val: Record<string, unknown>) => { Object.assign(browserStore, val); }),
                },
            },
        });
        const sendSpy = vi.spyOn(extensionDomClient, 'send').mockResolvedValue({success: true} as never);
        const prodHandlers = new Map(createBrowserEdgeAiHubHandlers().map(h => [h.type, h]));
        await expect(prodHandlers.get(EDGE_AI_HUB_SNAPSHOT_MESSAGE)!.handle(
            {type: EDGE_AI_HUB_SNAPSHOT_MESSAGE},
            {sender: {id: 'ext-prod', url: 'chrome-extension://ext-prod/options.html'}},
        )).resolves.toMatchObject({success: true});
        await expect(prodHandlers.get(EDGE_AI_PROBE_MIRRORS_MESSAGE)!.handle(
            {type: EDGE_AI_PROBE_MIRRORS_MESSAGE, preference: 'mirror'} as never,
            {sender: {id: 'ext-prod', url: 'chrome-extension://ext-prod/popup.html'}},
        )).resolves.toMatchObject({success: true});
        sendSpy.mockRestore();
    });

    it('routes offscreen edgeAi messages with sender guard and payload validation', async () => {
        const edgeAi = {
            probeHardware: vi.fn(async () => SAMPLE_HW),
            estimateStorage: vi.fn(async () => ({quota: 500, usage: 100})),
            cancelLocalTtsPrepare: vi.fn(() => true),
            cancelVideoAiPrepare: vi.fn(() => true),
            getActiveVideoAiDownloads: undefined as (() => Array<{model: string; progress?: {loaded: number; total: number}}>) | undefined,
            removeMangaModelAsset: vi.fn(async () => undefined),
            syncMirrorState: vi.fn(),
        };
        const routes = createEdgeAiRoutes({
            runtimeId: 'ext-1',
            translate: async () => '',
            ttsPlayer: {play: async () => undefined, stop: () => false, seek: () => false},
            fetchImage: async () => undefined,
            translateImage: async () => undefined,
            translateArea: async () => undefined,
            downloadOcrLanguages: async () => undefined,
            edgeAi,
        });

        const callRoute = (type: string, msg: Record<string, unknown>, sender: unknown = {id: 'ext-1'}) =>
            new Promise<Record<string, unknown>>((resolve) => {
                routes[type]!(msg, sender, (res) => resolve(res as Record<string, unknown>));
            });

        expect(await callRoute('EDGE_AI_PROBE_HARDWARE', {}, {id: 'wrong'})).toMatchObject({success: false});
        expect(await callRoute('EDGE_AI_PROBE_HARDWARE', {}, {id: 'ext-1', tab: {id: 1}})).toMatchObject({success: false});
        expect(await callRoute('EDGE_AI_PROBE_HARDWARE', {forceRefresh: true})).toMatchObject({success: true, hardware: SAMPLE_HW});
        expect(await callRoute('EDGE_AI_ESTIMATE_STORAGE', {})).toMatchObject({success: true, estimate: {quota: 500, usage: 100}});
        expect(await callRoute('LOCAL_TTS_CANCEL_PREPARE', {})).toMatchObject({success: true, cancelled: true});
        expect(await callRoute('VIDEO_AI_CANCEL_PREPARE', {model: 'small'})).toMatchObject({success: true, cancelled: true});
        expect(await callRoute('VIDEO_AI_CANCEL_PREPARE', {})).toMatchObject({success: true, cancelled: true});
        // 未注入 getActiveVideoAiDownloads 时返回空列表；注入后透传离屏活动下载快照。
        expect(await callRoute('VIDEO_AI_ACTIVE_DOWNLOADS', {})).toEqual({success: true, downloads: []});
        edgeAi.getActiveVideoAiDownloads = vi.fn(() => [{model: 'small', progress: {loaded: 50, total: 100}}]);
        expect(await callRoute('VIDEO_AI_ACTIVE_DOWNLOADS', {})).toEqual({
            success: true,
            downloads: [{model: 'small', progress: {loaded: 50, total: 100}}],
        });
        expect(await callRoute('MANGA_REMOVE_MODEL_ASSET', {kind: 'inpainting'})).toMatchObject({success: true});
        expect(await callRoute('MANGA_REMOVE_MODEL_ASSET', {kind: 'invalid'})).toMatchObject({success: false});
        expect(await callRoute('MANGA_REMOVE_MODEL_ASSET', {kind: 123})).toMatchObject({success: false});
        expect(await callRoute('EDGE_AI_SYNC_MIRROR_STATE', {
            preference: 'mirror',
            customMirrorUrl: 'https://mirror.example.com/',
            probes: [
                null,
                {origin: 'https://127.0.0.1', reachable: true, latencyMs: 5, probedAt: 100},
                {origin: 'https://hf-mirror.com/', reachable: true, latencyMs: 22, probedAt: 1000},
                {origin: 'https://modelscope.cn', reachable: false, error: 'HTTP_503'},
            ],
        })).toMatchObject({success: true});
        expect(edgeAi.syncMirrorState).toHaveBeenCalledWith({
            preference: 'mirror',
            customMirrorUrl: 'https://mirror.example.com',
            probes: [
                {id: 'hf-mirror', origin: 'https://hf-mirror.com', reachable: true, latencyMs: 22, probedAt: 1000},
                expect.objectContaining({id: 'modelscope', origin: 'https://modelscope.cn', reachable: false, latencyMs: null, error: 'HTTP_503'}),
            ],
        });
        expect(await callRoute('EDGE_AI_SYNC_MIRROR_STATE', {probes: 'not-array'})).toMatchObject({success: true});

        // Offscreen prepare schemas accept public HTTPS customMirrorUrl and reject SSRF hosts
        expect(parseOffscreenRequest('LOCAL_TTS_PREPARE', {preference: 'mirror', customMirrorUrl: 'https://mirror.example.com'})).toMatchObject({
            preference: 'mirror',
            customMirrorUrl: 'https://mirror.example.com',
        });
        expect(() => parseOffscreenRequest('LOCAL_TTS_PREPARE', {customMirrorUrl: 'https://127.0.0.1'})).toThrow(TypeError);
        expect(parseOffscreenRequest('VIDEO_AI_PREPARE', {model: 'tiny', preference: 'mirror', customMirrorUrl: 'https://mirror.example.com'})).toMatchObject({
            model: 'tiny',
            customMirrorUrl: 'https://mirror.example.com',
        });
        expect(() => parseOffscreenRequest('VIDEO_AI_PREPARE', {model: 'tiny', customMirrorUrl: 'https://localhost'})).toThrow(TypeError);

        // Missing edgeAi dependency returns disabled error
        const disabledRoutes = createEdgeAiRoutes({
            runtimeId: 'ext-1',
            translate: async () => '',
            ttsPlayer: {play: async () => undefined, stop: () => false, seek: () => false},
            fetchImage: async () => undefined,
            translateImage: async () => undefined,
            translateArea: async () => undefined,
            downloadOcrLanguages: async () => undefined,
        });
        const disabledRes = await new Promise<Record<string, unknown>>((resolve) => {
            disabledRoutes.EDGE_AI_PROBE_HARDWARE!({}, {id: 'ext-1'}, (res) => resolve(res as Record<string, unknown>));
        });
        expect(disabledRes).toMatchObject({success: false});
    });

    it('closes cancel, storage quota, and per-asset removal gaps across TTS, Whisper ASR, and Manga OCR', async () => {
        // 1. Local TTS cancel & quota check
        vi.stubGlobal('window', globalThis);
        expect(cancelLocalTtsModelPrepare()).toBe(false);
        const emptyCache = {
            match: vi.fn(async () => undefined),
            put: vi.fn(async () => undefined),
            delete: vi.fn(async () => true),
        };
        vi.stubGlobal('caches', {open: vi.fn(async () => emptyCache), delete: vi.fn(async () => true)});
        vi.stubGlobal('navigator', {
            language: 'en-US',
            storage: {estimate: vi.fn(async () => ({quota: 10 * 1024 * 1024, usage: 5 * 1024 * 1024}))},
        });
        await expect(cacheLocalTtsModelFiles()).rejects.toMatchObject({name: 'QuotaExceededError'});

        // Rejected navigator.storage.estimate() falls back gracefully without unhandled rejection
        vi.stubGlobal('navigator', {
            language: 'en-US',
            storage: {estimate: vi.fn(async () => { throw new Error('estimate denied'); })},
        });
        vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('stop-fetch'); }));
        await expect(cacheLocalTtsModelFiles()).rejects.toThrow();
        await expect(cacheVideoAiModelFiles('tiny', 'q4')).rejects.toThrow();

        vi.stubGlobal('navigator', {language: 'en-US'});
        const preAborted = new AbortController();
        preAborted.abort();
        await expect(prepareLocalTtsModel(false, undefined, preAborted.signal, {
            preference: 'mirror',
            customMirrorUrl: 'https://mirror.example.com',
        })).rejects.toMatchObject({name: 'AbortError'});

        vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')));
        })));
        const ttsPending = cacheLocalTtsModelFiles();
        await Promise.resolve();
        await Promise.resolve();
        expect(cancelLocalTtsModelPrepare()).toBe(true);
        await expect(ttsPending).rejects.toMatchObject({name: 'AbortError'});

        // 2. Video ASR cancel & quota check
        expect(cancelVideoAiModelPrepare('tiny')).toBe(false);
        vi.stubGlobal('navigator', {
            language: 'en-US',
            storage: {estimate: vi.fn(async () => ({quota: 1024, usage: 512}))},
        });
        await expect(cacheVideoAiModelFiles('tiny', 'q4')).rejects.toMatchObject({name: 'QuotaExceededError'});

        const videoAbort = new AbortController();
        videoAbort.abort();
        await expect(cacheVideoAiModelFiles('tiny', 'q4', undefined, {signal: videoAbort.signal}))
            .rejects.toMatchObject({name: 'AbortError'});

        // Mid-loop abort after first cached file triggers loop-top abort guard
        const midLoopAbort = new AbortController();
        let matchCount = 0;
        const midAbortCache = {
            match: vi.fn(async () => {
                matchCount += 1;
                if (matchCount === 1) {
                    midLoopAbort.abort();
                    return new Response('ok', {headers: {'Content-Length': '2'}});
                }
                return undefined;
            }),
            put: vi.fn(async () => undefined),
            delete: vi.fn(async () => true),
        };
        vi.stubGlobal('caches', {open: vi.fn(async () => midAbortCache), delete: vi.fn(async () => true)});
        await expect(cacheVideoAiModelFiles('tiny', 'q4', undefined, {signal: midLoopAbort.signal}))
            .rejects.toMatchObject({name: 'AbortError'});

        // Undefined navigator during video cache storage check proceeds cleanly to fetch
        vi.stubGlobal('caches', {open: vi.fn(async () => emptyCache), delete: vi.fn(async () => true)});
        vi.stubGlobal('navigator', undefined);
        vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('stop-after-estimate'); }));
        await expect(cacheVideoAiModelFiles('tiny', 'q4')).rejects.toThrow();

        // Keep-warm worker metadata normalization + selective cancel skipping keepWarm and unmatched queued models
        vi.stubGlobal('window', {
            ...globalThis,
            location: {href: 'chrome-extension://ext/offscreen.html'},
            setTimeout: globalThis.setTimeout.bind(globalThis),
            clearTimeout: globalThis.clearTimeout.bind(globalThis),
        });
        vi.stubGlobal('navigator', {language: 'en-US'});
        class FakeWhisperWorker {
            onmessage: ((event: {data: Record<string, unknown>}) => void) | null = null;
            onerror: ((event: unknown) => void) | null = null;
            postMessage(msg: {requestId: number; type: string}) {
                queueMicrotask(() => {
                    this.onmessage?.({
                        data: {
                            requestId: msg.requestId,
                            success: true,
                            model: 'tiny',
                            backend: 'other',
                            gpuInfo: 'TestGPU',
                            threads: 4,
                            dtype: 'q4',
                        },
                    });
                });
            }
            terminate() {}
        }
        vi.stubGlobal('Worker', FakeWhisperWorker as unknown as typeof Worker);
        const warmPrepared = await prepareLocalVideoTranscriptionModel('tiny', {keepWarm: true});
        expect(warmPrepared).toMatchObject({model: 'tiny', backend: undefined, gpuInfo: 'TestGPU', threads: 4});
        disposeLocalVideoTranscriber();

        vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')));
        })));
        const videoFirst = prepareLocalVideoTranscriptionModel('tiny', {
            keepWarm: false,
            preference: 'mirror',
            customMirrorUrl: 'https://mirror.example.com',
        });
        const videoKeepWarmQueued = prepareLocalVideoTranscriptionModel('tiny', {keepWarm: true});
        const videoQueued = prepareLocalVideoTranscriptionModel('base', {keepWarm: false});
        await Promise.resolve();
        await Promise.resolve();
        // Calling with 'tiny' skips queued keepWarm and queued 'base' while aborting active 'tiny'
        expect(cancelVideoAiModelPrepare('tiny')).toBe(true);
        // Calling without model immediately removes queued 'base' from pendingPrepare before queue drains
        expect(cancelVideoAiModelPrepare()).toBe(true);
        await expect(videoFirst).rejects.toMatchObject({name: 'AbortError'});
        await expect(videoQueued).rejects.toMatchObject({name: 'AbortError'});
        await videoKeepWarmQueued.catch(() => undefined);
        disposeLocalVideoTranscriber();

        // 3. Manga OCR per-asset removal (including active/errored download state cleanup) & quota check
        const deletedUrls: string[] = [];
        let onDeleteHook: (() => void) | undefined;
        const mangaCache = {
            match: vi.fn(async () => undefined),
            put: vi.fn(async () => undefined),
            delete: vi.fn(async (url: string) => {
                deletedUrls.push(url);
                const hook = onDeleteHook;
                onDeleteHook = undefined;
                hook?.();
                return true;
            }),
        };
        const deleteCache = vi.fn(async () => true);
        vi.stubGlobal('caches', {open: vi.fn(async () => mangaCache), delete: deleteCache});

        // Sufficient storage passes budget check and leaves errored download state to verify cleanup on remove
        vi.stubGlobal('navigator', {
            language: 'en-US',
            storage: {estimate: vi.fn(async () => ({quota: 10_000_000_000, usage: 0}))},
        });
        vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down'); }));
        await expect(loadMangaOcrAssets()).rejects.toThrow();
        // Removing inpainting while OCR download state is active leaves OCR state untouched
        await removeMangaModelAsset('inpainting');
        deletedUrls.length = 0;
        // Concurrent new download during delete preserves the newer owner
        let concurrentInpaint: Promise<unknown> | undefined;
        onDeleteHook = () => {
            concurrentInpaint = loadMangaInpaintAsset().catch(() => undefined);
        };
        await removeMangaModelAsset('ocr');
        await concurrentInpaint;
        deletedUrls.length = 0;
        // Now download is inpainting; removing ocr leaves inpainting state untouched, then removing inpainting clears it
        await removeMangaModelAsset('ocr');
        expect(deletedUrls).toHaveLength(MANGA_OCR_ASSETS.length);
        deletedUrls.length = 0;

        await removeMangaModelAsset('inpainting');
        expect(deletedUrls).toEqual([MANGA_INPAINT_ASSET.url]);
        deletedUrls.length = 0;

        // Fresh OCR error cleared cleanly by removeMangaModelAsset('ocr')
        await expect(loadMangaOcrAssets()).rejects.toThrow();
        await removeMangaModelAsset('ocr');
        deletedUrls.length = 0;

        // Concurrent new download during removeMangaModelAsset('inpainting') preserves newer owner
        await expect(loadMangaInpaintAsset()).rejects.toThrow();
        let concurrentOcr: Promise<unknown> | undefined;
        onDeleteHook = () => {
            concurrentOcr = loadMangaOcrAssets().catch(() => undefined);
        };
        await removeMangaModelAsset('inpainting');
        await concurrentOcr;
        deletedUrls.length = 0;

        await removeMangaModelAsset('segmentation');
        expect(deletedUrls).toEqual([MANGA_TEXT_SEGMENTATION_ASSET.url]);

        await removeMangaModelAsset('all');
        expect(deleteCache).toHaveBeenCalledWith(MANGA_OCR_CACHE);

        vi.stubGlobal('navigator', {
            language: 'en-US',
            storage: {estimate: vi.fn(async () => ({quota: 1024, usage: 512}))},
        });
        await expect(loadMangaInpaintAsset()).rejects.toMatchObject({name: 'QuotaExceededError'});
        await expect(loadMangaOcrAssets()).rejects.toMatchObject({name: 'QuotaExceededError'});

        // Rejected navigator.storage.estimate() falls back gracefully in Manga asset loader too
        vi.stubGlobal('navigator', {
            language: 'en-US',
            storage: {estimate: vi.fn(async () => { throw new Error('estimate failed'); })},
        });
        await expect(loadMangaInpaintAsset()).rejects.toThrow();

        // Locked manga removal via mangaOcr.ts disposes runtimes/worker ports and clears per-asset cache safely
        deletedUrls.length = 0;
        await removeManagedMangaModelAsset('ocr');
        expect(deletedUrls).toHaveLength(MANGA_OCR_ASSETS.length);
        deletedUrls.length = 0;
        await removeManagedMangaModelAsset('inpainting');
        expect(deletedUrls).toEqual([MANGA_INPAINT_ASSET.url]);
        deletedUrls.length = 0;
        await removeManagedMangaModelAsset('segmentation');
        expect(deletedUrls).toEqual([MANGA_TEXT_SEGMENTATION_ASSET.url]);
        await removeManagedMangaModelAsset('all');
        expect(deleteCache).toHaveBeenCalledWith(MANGA_OCR_CACHE);
    });

    it('routes every Edge AI Resource Hub offscreen RPC through real createOffscreenMessageListener without unhandled message types', async () => {
        const runtimeId = 'edge-ai-hub-test-ext';
        const listener = createOffscreenMessageListener({
            runtimeId,
            translate: vi.fn(async () => ''),
            ttsPlayer: {play: vi.fn(async () => undefined), stop: vi.fn(() => false), seek: vi.fn(() => false)},
            fetchImage: vi.fn(async () => ''),
            translateImage: vi.fn(async () => ({})),
            translateArea: vi.fn(async () => ({})),
            downloadOcrLanguages: vi.fn(async () => undefined),
            mangaModelStatus: vi.fn(async () => ({
                ready: false,
                bytes: 0,
                inpaintingReady: true,
                segmentationReady: false,
                source: 'auto',
            })),
            localTranslation: {
                translate: vi.fn(async () => ''),
                prepare: vi.fn(async () => ({version: 2 as const, tasks: []})),
                pause: vi.fn(async () => ({version: 2 as const, tasks: []})),
                status: vi.fn(async () => ({models: [{model: 'fluentread/opus-zh-en', downloaded: false}], version: 2 as const, tasks: []})),
                removeModel: vi.fn(async () => undefined),
            },
            localTts: {
                synthesize: vi.fn(async () => ({audio: new ArrayBuffer(0), contentType: 'audio/wav' as const, voice: 'zf_001'})),
                prepare: vi.fn(async () => ({warm: false, models: []})),
                status: vi.fn(async () => ({models: [{model: 'kokoro-v1.1-zh', downloaded: false, downloadSizeMb: 343}]})),
                removeModel: vi.fn(async () => undefined),
            },
            videoAi: {
                transcribe: vi.fn(async () => ({text: '', segments: [], language: 'en'})),
                prepare: vi.fn(async () => ({model: 'tiny' as const, backend: 'wasm' as const, warm: false})),
                cancel: vi.fn(async () => undefined),
                removeModel: vi.fn(async () => undefined),
            },
            informationHighlight: {
                status: vi.fn(async () => ({phase: 'idle', downloaded: false, downloadedBytes: 0, totalBytes: 490_043_908})),
                prepare: vi.fn(async () => ({phase: 'downloading', downloaded: false, downloadedBytes: 0, totalBytes: 490_043_908})),
                pause: vi.fn(async () => ({phase: 'paused', downloaded: false, downloadedBytes: 0, totalBytes: 490_043_908})),
                remove: vi.fn(async () => ({phase: 'idle', downloaded: false, downloadedBytes: 0, totalBytes: 490_043_908})),
                score: vi.fn(async () => ({})),
            },
            edgeAi: {
                probeHardware: vi.fn(async () => SAMPLE_HW),
                estimateStorage: vi.fn(async () => ({quota: 10_000_000_000, usage: 500_000})),
                cancelLocalTtsPrepare: vi.fn(() => true),
                cancelVideoAiPrepare: vi.fn(() => true),
                removeMangaModelAsset: vi.fn(async () => undefined),
                syncMirrorState: vi.fn(),
            },
        });

        const dispatchedTypes: string[] = [];
        const offscreenSend = async <TResponse,>(message: Record<string, unknown>): Promise<TResponse> => {
            dispatchedTypes.push(String(message.type));
            return new Promise<TResponse>((resolve, reject) => {
                const handled = listener(
                    {...message, target: 'offscreen'},
                    {id: runtimeId},
                    (response) => resolve(response as TResponse),
                );
                if (!handled) {
                    reject(new Error(`Unhandled offscreen message type: ${String(message.type)}`));
                }
            });
        };

        const storageData: Record<string, unknown> = {};
        const hub = createEdgeAiResourceHub(createEdgeAiHubOffscreenAdapters({
            offscreen: {send: offscreenSend as never},
            storage: {
                get: async (keys) => Array.isArray(keys)
                    ? Object.fromEntries(keys.map(key => [key, storageData[key]]))
                    : {[keys]: storageData[keys]},
                set: async (value) => { Object.assign(storageData, value); },
            },
            probeMirrors: async () => [],
            readVideoCacheState: async () => ({models: [], localModels: [], sharedModels: []}),
            now: () => 5000,
        }));

        const snapshot = await hub.getSnapshot({forceHardwareRefresh: false});
        expect(snapshot.hardware).toEqual(SAMPLE_HW);
        expect(snapshot.storage.quotaBytes).toBe(10_000_000_000);
        expect(snapshot.items.some(item => item.id === 'local-ocr:ocr')).toBe(true);
        expect(snapshot.items.some(item => item.id === 'local-ocr:inpainting' && item.downloaded)).toBe(true);
        expect(dispatchedTypes).toContain('FLUENT_READ_MANGA_MODEL_STATUS_OFFSCREEN');
        expect(dispatchedTypes).not.toContain('MANGA_MODEL_STATUS');

        await hub.probeMirrors({preference: 'auto'});
        await hub.runAction({engine: 'local-translation', modelId: 'fluentread/opus-zh-en', action: 'prepare'});
        await hub.runAction({engine: 'local-translation', modelId: 'fluentread/opus-zh-en', action: 'pause'});
        await hub.runAction({engine: 'local-translation', modelId: 'fluentread/opus-zh-en', action: 'remove'});
        await hub.runAction({engine: 'local-ocr', modelId: 'ocr', action: 'remove'});
        await hub.runAction({engine: 'local-tts', modelId: 'kokoro-v1.1-zh', action: 'prepare'});
        await hub.runAction({engine: 'local-tts', modelId: 'kokoro-v1.1-zh', action: 'cancel'});
        await hub.runAction({engine: 'local-tts', modelId: 'kokoro-v1.1-zh', action: 'remove'});
        await hub.runAction({engine: 'local-asr', modelId: 'tiny', action: 'prepare'});
        await hub.runAction({engine: 'local-asr', modelId: 'tiny', action: 'cancel'});
        await hub.runAction({engine: 'local-asr', modelId: 'tiny', action: 'remove'});
        await hub.runAction({engine: 'information-highlight', modelId: 'qwen2.5-0.5b', action: 'prepare'});
        await hub.runAction({engine: 'information-highlight', modelId: 'qwen2.5-0.5b', action: 'pause'});
        await hub.runAction({engine: 'information-highlight', modelId: 'qwen2.5-0.5b', action: 'remove'});
    });
});
