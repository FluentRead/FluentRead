/**
 * @file src/app/offscreen/runtime.ts
 * 文件职责：作为 Chrome Offscreen 与 Firefox/Safari MV2 后台 iframe 共用 DOM 页面的组合根，创建独占 TTS 播放器并安装一次 runtime 消息监听，把浏览器资源按需懒加载适配给各离屏用例。
 * 主要内容：在首次收到对应消息时按需动态导入图片 OCR/漫画（并注入 Safari 同源后台回传通道）、Chrome 翻译、字幕读音标注、本地视频转写/模型迁移与本地朗读模块，减少离屏文档冷启动解析开销；保持本地翻译下载通知同步接入，将 base64 音频解码为 Uint8Array，注入 Audio、Blob URL 与扩展 ID 校验，暴露跨引擎常驻 Worker LRU 内存总闸的运行态快照与空闲驱逐入口，并在 pagehide 时仅释放已实际加载创建的离屏资源与重置常驻总闸。
 * 模块边界：本文件只负责 Web API 资源与用例按需装配，不解析业务消息、不实现 OCR/翻译，也不创建 Offscreen document；两种浏览器容器的文档生命周期均由 platform/offscreen client 和 WXT 入口管理。
 */
import {demoteMirrorOrigin, rememberPreferredMirrorOrigin} from '@/src/core/assets/mirrors';
import {recordMirrorProbeResults} from '@/src/core/edge-ai/mirrorPolicy';
import {asArrayBufferBytes} from '@/src/shared/function/arrayBufferBytes';
import {sharedLocalModelResidency, type LocalModelResidencySnapshot} from '@/src/shared/onnx/modelResidency';
import {browserCapabilities} from '@/src/platform/browser/capabilities';
import {probeEdgeHardwareCapabilities} from '@/src/platform/browser/edgeHardwareProbe';
import {setSharedModelMirrorPreferences} from '@/src/platform/http/modelDownloads';
import {createExtensionPageRuntime, installExtensionPageMessageListener, type ExtensionPageMessageTarget} from '@/src/platform/offscreen/extensionPageMessaging';
import {createOffscreenMessageListener} from './messageRouter';
import {parseSelectionTtsRoute} from '@/src/features/selection-translation/protocol';
import {createCoalescedDownloadNotifier, createDownloadProgressPublisher, LOCAL_TTS_DOWNLOAD_ID, ocrLanguageDownloadId, videoModelDownloadId} from '@/src/core/download/progress';
import {normalizeVideoLocalTranscriptionModel} from '@/src/features/video-subtitle/transcription';
import {createReadAlongStreamPlayer, createSelectionTtsPlayer, type ReadAlongAudioContextPort} from './ttsPlayback';
import type {ReadAlongPortEvent} from '@/src/core/messaging/offscreen';
import {disposeChromeTranslationModels, translateWithChromeApi, type ChromeTranslationEnvironment} from './translation';
import {
    disposeLocalTranslationWorker,
    configureLocalTranslationDownloadNotifications,
    pauseLocalTranslationModelDownload,
    getLocalTranslationModelStatus,
    prepareLocalTranslationModel,
    removeLocalTranslationModel,
    translateLocalText,
} from '@/src/features/local-translation/offscreen/translation';

type ImageTranslationModule = typeof import('./imageTranslation');
type ReadingAnnotationRuntime = ReturnType<typeof import('@/src/features/video-subtitle/offscreen/readingAnnotation').createReadingAnnotationRuntime>;
type VideoTranscriptionModule = typeof import('@/src/features/video-subtitle/offscreen/transcription');
type VideoModelCacheModule = typeof import('@/src/features/video-subtitle/offscreen/modelCache');
type LocalTtsModule = typeof import('@/src/features/local-tts/offscreen/tts');

function decodeAudioBase64(audioBase64: string): Uint8Array {
    const binary = atob(audioBase64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
}

function createLazyLoader<T>(
    load: () => Promise<T>,
    disposeLoaded?: (value: T) => void,
): {load(): Promise<T>; getLoaded(): T | null; isLoading(): boolean; dispose(): void} {
    let loaded: T | null = null;
    let pending: Promise<T> | null = null;
    let disposed = false;
    return {
        load: () => {
            if (disposed) return Promise.reject(new Error('Offscreen runtime disposed'));
            return pending ??= load().then(
                (value) => {
                    if (disposed) {
                        pending = null;
                        disposeLoaded?.(value);
                        throw new Error('Offscreen runtime disposed');
                    }
                    loaded = value;
                    return value;
                },
                (error) => {
                    pending = null;
                    throw error;
                },
            );
        },
        getLoaded: () => loaded,
        isLoading: () => pending !== null && loaded === null,
        dispose: () => {
            disposed = true;
            pending = null;
            if (loaded) {
                const value = loaded;
                loaded = null;
                disposeLoaded?.(value);
            }
        },
    };
}

/** 读取当前 Offscreen 文档内跨引擎常驻 Worker LRU 内存总闸的运行态快照。 */
export function getOffscreenModelResidencySnapshot(): LocalModelResidencySnapshot {
    return sharedLocalModelResidency.getSnapshot();
}

/** 主动按 LRU 顺序驱逐空闲常驻本地推理引擎（默认全部空闲驱逐）。 */
export function evictIdleOffscreenModels(targetCapacity = 0): number {
    return sharedLocalModelResidency.evictIdle(targetCapacity);
}

/** 组装 Offscreen 的实验 API、Audio/Blob 与按需动态加载的离屏能力。 */
export function startOffscreenApp(): void {
    const runtime = browserCapabilities.browser === 'safari'
        ? createExtensionPageRuntime(() => chrome.runtime, () => window.parent === window ? undefined : window.parent as unknown as ExtensionPageMessageTarget, () => window.location.href)
        : chrome.runtime;
    const downloadNotifications = createCoalescedDownloadNotifier((snapshot) => new Promise<void>((resolve) => {
        try {
            runtime.sendMessage({type: 'fluentReadLocalTranslationDownloadProgress', snapshot}, () => {
                try {void runtime.lastError;} catch { /* 已失效的 runtime 无需再次通知。 */ }
                resolve();
            });
        } catch {resolve();}
    }));
    configureLocalTranslationDownloadNotifications(downloadNotifications.notify);
    // 离屏页面不能直接写扩展存储；进度交给后台转存，设置页与网页内界面再从存储变化事件读取。
    // 15 秒心跳在连接等待或磁盘落盘停顿期维持 MV3 Service Worker 活跃并刷新存储时间戳。
    const downloads = createDownloadProgressPublisher((message) => {
        runtime.sendMessage(message, () => void runtime.lastError);
    }, {heartbeatIntervalMs: 15_000});

    const imageTranslation = createLazyLoader<ImageTranslationModule>(
        async () => {
            const mod = await import('./imageTranslation');
            // 图片文字翻译、取消与进度也必须经同一通道；Safari 原生 runtime 不把子 iframe 消息交给后台页。
            mod.configureImageOffscreenBackgroundRuntime(runtime);
            return mod;
        },
        (mod) => {
            mod.configureImageOffscreenBackgroundRuntime(undefined);
            mod.disposeImageOcrWorker();
            mod.disposeMangaModels();
        },
    );
    let chromeTranslationUsed = false;
    let localTtsPrepareLoading = false;
    let localTtsPrepareCancelPending = false;
    const loadingVideoPrepareModels = new Set<string>();
    const pendingVideoPrepareCancels = new Set<string>();
    const readingAnnotation = createLazyLoader<ReadingAnnotationRuntime>(
        () => import('@/src/features/video-subtitle/offscreen/readingAnnotation').then((mod) => (
            mod.createReadingAnnotationRuntime({
                createWorker: () => new Worker(chrome.runtime.getURL('readingAnnotationWorker.js'), {type: 'module'}),
            })
        )),
        (instance) => instance.dispose(),
    );
    const videoTranscription = createLazyLoader<VideoTranscriptionModule>(
        () => import('@/src/features/video-subtitle/offscreen/transcription'),
        (mod) => {
            if ('disposeLocalVideoTranscriber' in mod) mod.disposeLocalVideoTranscriber();
        },
    );
    const videoModelCache = createLazyLoader<VideoModelCacheModule>(() => import('@/src/features/video-subtitle/offscreen/modelCache'));
    const localTts = createLazyLoader<LocalTtsModule>(
        () => import('@/src/features/local-tts/offscreen/tts'),
        (mod) => mod.disposeLocalTtsWorker(),
    );

    const loadVideoTranscriptionForPrepare = async (model: string | undefined): Promise<VideoTranscriptionModule> => {
        const normalizedModel = normalizeVideoLocalTranscriptionModel(model);
        pendingVideoPrepareCancels.delete(normalizedModel);
        loadingVideoPrepareModels.add(normalizedModel);
        let mod: VideoTranscriptionModule;
        try {
            mod = await videoTranscription.load();
        } finally {
            loadingVideoPrepareModels.delete(normalizedModel);
        }
        if (pendingVideoPrepareCancels.delete(normalizedModel) || pendingVideoPrepareCancels.delete('*')) {
            throw new DOMException('视频语音模型准备已取消', 'AbortError');
        }
        return mod;
    };

    const ttsPlayer = createSelectionTtsPlayer({
        createAudio: () => new Audio(),
        decodeBase64: decodeAudioBase64,
        createObjectUrl: (bytes, contentType) => URL.createObjectURL(new Blob([asArrayBufferBytes(bytes)], {type: contentType})),
        revokeObjectUrl: (url) => URL.revokeObjectURL(url),
        notifyProgress: (request, progress, position) => {
            void runtime.sendMessage({type: 'selectionTtsPlaybackState', ...parseSelectionTtsRoute(request), state: 'progress', progress, position}, () => {void runtime.lastError;});
        },
        notify: (request, state, error) => {
            void runtime.sendMessage({
                type: 'selectionTtsPlaybackState',
                ...parseSelectionTtsRoute(request),
                state,
                error: error instanceof Error ? error.message : undefined,
            }, () => {
                // Firefox 的 chrome 命名空间只提供 callback；两种容器共用此通知路径。
                void runtime.lastError;
            });
        },
    });
    // Read-Along 端口统一由后台 readAlongPortRelay 接管并通过 ttsRoutes / runtime.sendMessage 中继，
    // 避免离屏文档与后台同时响应同一 READ_ALONG_PORT_NAME 连接导致重复入队和双发进度事件。
    const emitReadAlongEvent = (event: ReadAlongPortEvent) => {
        void runtime.sendMessage(event, () => { void runtime.lastError; });
    };
    const readAlongPlayer = createReadAlongStreamPlayer({
        createAudioContext: () => new AudioContext() as unknown as ReadAlongAudioContextPort,
        synthesizeStream: async (request, onChunk, signal) => (await localTts.load()).synthesizeLocalTtsStream(request, onChunk, signal),
        emitEvent: emitReadAlongEvent,
    });
    const listener = createOffscreenMessageListener({
        runtimeId: chrome.runtime.id,
        readingAnnotation: {
            annotate: async (input, signal) => (await readingAnnotation.load()).annotate(input, signal),
        },
        translate: async (data, signal) => {
            chromeTranslationUsed = true;
            return translateWithChromeApi(data, self as ChromeTranslationEnvironment, signal);
        },
        ttsPlayer,
        readAlongPlayer,
        translateImage: async (...args) => (await imageTranslation.load()).translateImageInOffscreen(...args),
        translateArea: async (...args) => (await imageTranslation.load()).translateAreaInOffscreen(...args),
        cropArea: async (image, selection, signal) => (await imageTranslation.load()).cropAreaInOffscreen(image, selection, signal),
        fetchImage: async (...args) => (await imageTranslation.load()).fetchImageInOffscreen(...args),
        // 后台按语言逐个请求；标识与界面按语言订阅的键一致。
        downloadOcrLanguages: (languages) => downloads.track(
            ocrLanguageDownloadId(languages.join('-')),
            async onProgress => (await imageTranslation.load()).downloadImageOcrLanguages(languages, undefined, onProgress),
        ),
        removeOcrLanguages: async (languages) => (await imageTranslation.load()).removeImageOcrLanguages(languages),
        mangaModelStatus: async () => {
            const mod = await imageTranslation.load();
            return {...await mod.mangaOcrModelStatus(mod.mangaInferenceClient.getDownloadState()), inference: mod.mangaInferenceClient.getDiagnostics()};
        },
        removeMangaModels: async () => (await imageTranslation.load()).removeMangaModels(),
        videoAi: {
            transcribe: async (request) => (await videoTranscription.load()).transcribeLocalVideoAudio(request),
            // 预热只加载已缓存的模型；只有预下载才有网络进度可发布。
            prepare: (request) => request.keepWarm === true
                ? loadVideoTranscriptionForPrepare(request.model).then((mod) => mod.prepareLocalVideoTranscriptionModel(request.model, {keepWarm: true, streamId: request.streamId}))
                : downloads.track(
                    videoModelDownloadId(normalizeVideoLocalTranscriptionModel(request.model)),
                    async onProgress => (await loadVideoTranscriptionForPrepare(request.model)).prepareLocalVideoTranscriptionModel(request.model, {
                        keepWarm: false,
                        onProgress,
                        preference: request.preference,
                        ...(request.customMirrorUrl ? {customMirrorUrl: request.customMirrorUrl} : {}),
                    }),
                ),
            cancel: async (streamId, reason) => {
                const mod = videoTranscription.getLoaded();
                if (!mod && !videoTranscription.isLoading()) return;
                await (mod ?? await videoTranscription.load()).cancelLocalVideoTranscription(streamId, reason);
            },
            removeModel: async request => (await videoTranscription.load()).removeLocalVideoTranscriptionModel(request.model),
            shareModel: request => downloads.track(
                videoModelDownloadId(normalizeVideoLocalTranscriptionModel(request.model)),
                async onProgress => {
                    const [cacheMod, transcriptionMod] = await Promise.all([videoModelCache.load(), videoTranscription.load()]);
                    return cacheMod.moveVideoAiModelToSharedDirectory(request.model, onProgress, transcriptionMod.removeLocalVideoTranscriptionModel);
                },
            ),
        },
        localTranslation: {
            translate: (request, signal) => translateLocalText(request, signal),
            prepare: (request) => {
                const options = request.preference || request.mirrorUrl ? {
                    ...(request.preference ? {preference: request.preference} : {}),
                    ...(request.mirrorUrl ? {mirrorUrl: request.mirrorUrl} : {}),
                } : undefined;
                return options ? prepareLocalTranslationModel(request.model, options) : prepareLocalTranslationModel(request.model);
            },
            pause: (request) => pauseLocalTranslationModelDownload(request.model),
            status: getLocalTranslationModelStatus,
            removeModel: request => removeLocalTranslationModel(request.model),
            dispose: disposeLocalTranslationWorker,
        },
        localTts: {
            synthesize: async (request, signal) => (await localTts.load()).synthesizeLocalTts(
                request.text,
                request.language,
                request.voice,
                signal,
                request.speed,
            ),
            prepare: (request) => downloads.track(
                LOCAL_TTS_DOWNLOAD_ID,
                async report => {
                    localTtsPrepareCancelPending = false;
                    localTtsPrepareLoading = true;
                    let mod: LocalTtsModule;
                    try {
                        mod = await localTts.load();
                    } finally {
                        localTtsPrepareLoading = false;
                    }
                    if (localTtsPrepareCancelPending) {
                        localTtsPrepareCancelPending = false;
                        throw new DOMException('本地 TTS 模型准备已取消', 'AbortError');
                    }
                    return request.preference || request.customMirrorUrl
                        ? mod.prepareLocalTtsModel(request.keepWarm === true, report, undefined, {
                            ...(request.preference ? {preference: request.preference} : {}),
                            ...(request.customMirrorUrl ? {customMirrorUrl: request.customMirrorUrl} : {}),
                        })
                        : mod.prepareLocalTtsModel(request.keepWarm === true, report);
                },
            ),
            status: async () => (await localTts.load()).getLocalTtsModelStatus(),
            removeModel: async () => { await (await localTts.load()).removeLocalTtsModel(); },
        },
        edgeAi: {
            probeHardware: (forceRefresh) => probeEdgeHardwareCapabilities({forceRefresh}),
            estimateStorage: async () => {
                const estimate = await navigator.storage?.estimate?.().catch(() => undefined);
                return estimate ? {quota: estimate.quota, usage: estimate.usage} : null;
            },
            cancelLocalTtsPrepare: () => {
                const mod = localTts.getLoaded();
                if (mod) return mod.cancelLocalTtsModelPrepare();
                if (localTtsPrepareLoading) {
                    localTtsPrepareCancelPending = true;
                    return true;
                }
                return false;
            },
            cancelVideoAiPrepare: (model) => {
                const mod = videoTranscription.getLoaded();
                if (mod) return mod.cancelVideoAiModelPrepare(model);
                const key = model ? normalizeVideoLocalTranscriptionModel(model) : '*';
                if (loadingVideoPrepareModels.size === 0 || (key !== '*' && !loadingVideoPrepareModels.has(key))) return false;
                pendingVideoPrepareCancels.add(key);
                return true;
            },
            getActiveVideoAiDownloads: () => videoTranscription.getLoaded()?.getActiveVideoAiModelDownloads() ?? [],
            removeMangaModelAsset: async (kind) => (await imageTranslation.load()).removeMangaModelAsset(kind),
            syncMirrorState: ({preference, customMirrorUrl, probes}) => {
                setSharedModelMirrorPreferences({preference, customMirrorUrl});
                if (probes.length > 0) {
                    recordMirrorProbeResults(probes);
                    const reachableSlowestFirst = probes
                        .filter(item => item.reachable && item.latencyMs !== null)
                        .sort((left, right) => right.latencyMs! - left.latencyMs!);
                    for (const item of reachableSlowestFirst) rememberPreferredMirrorOrigin(item.origin);
                    for (const item of probes) {
                        if (!item.reachable && item.error !== 'aborted') demoteMirrorOrigin(item.origin);
                    }
                }
            },
        },
    });

    chrome.runtime.onMessage.addListener(listener);
    const removePageListener = browserCapabilities.browser === 'safari'
        ? installExtensionPageMessageListener(window as unknown as ExtensionPageMessageTarget, listener)
        : undefined;
    window.addEventListener('pagehide', () => {
        chrome.runtime.onMessage.removeListener?.(listener);
        removePageListener?.();
        downloadNotifications.dispose();
        readingAnnotation.dispose();
        ttsPlayer.dispose();
        readAlongPlayer.dispose();
        if (chromeTranslationUsed) {
            chromeTranslationUsed = false;
            disposeChromeTranslationModels(self as ChromeTranslationEnvironment);
        }
        imageTranslation.dispose();
        disposeLocalTranslationWorker();
        localTts.dispose();
        videoTranscription.dispose();
        videoModelCache.dispose();
        sharedLocalModelResidency.reset();
    }, {once: true});
}
