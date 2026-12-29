/**
 * @file src/app/offscreen/runtime.ts
 * 文件职责：作为 Chrome Offscreen 与 Firefox/Safari MV2 后台 iframe 共用 DOM 页面的组合根，创建独占 TTS 播放器并安装一次 runtime 消息监听，把浏览器资源按需懒加载适配给各离屏用例。
 * 主要内容：在首次收到对应消息时按需动态导入图片 OCR/漫画（并注入 Safari 同源后台回传通道）、Chrome 翻译、本地翻译、硬件能力探测、字幕读音标注、本地视频转写/模型迁移与本地朗读模块，减少离屏文档冷启动解析开销；单次资源中心概览收集在未加载重型模块时仅读取轻量缓存状态并按需补种镜像测速；优先使用原生 Uint8Array.fromBase64 解码音频并回退共享 base64ToBytes，暴露跨引擎常驻 Worker LRU 内存总闸的运行态快照与空闲驱逐入口，并在 pagehide 时仅释放已实际加载创建的离屏资源与重置常驻总闸。
 * 模块边界：本文件只负责 Web API 资源与用例按需装配，不解析业务消息、不实现 OCR/翻译，也不创建 Offscreen document；两种浏览器容器的文档生命周期均由 platform/offscreen client 和 WXT 入口管理。
 */
import {demoteMirrorOrigin, rememberPreferredMirrorOrigin} from '@/src/core/assets/mirrors';
import {getCachedMirrorProbeResults, recordMirrorProbeResults} from '@/src/core/edge-ai/mirrorPolicy';
import type {EdgeMirrorProbeResult} from '@/src/core/edge-ai/types';
import {asArrayBufferBytes} from '@/src/shared/function/arrayBufferBytes';
import {base64ToBytes} from '@/src/shared/function/base64';
import {sharedLocalModelResidency, type LocalModelResidencySnapshot} from '@/src/shared/onnx/modelResidency';
import {browserCapabilities} from '@/src/platform/browser/capabilities';
import {setSharedModelMirrorPreferences} from '@/src/platform/http/modelDownloads';
import {OFFSCREEN_BOOTSTRAPPED_MESSAGE_TYPE} from '@/src/platform/offscreen/client';
import {createExtensionPageRuntime, installExtensionPageMessageListener, type ExtensionPageMessageTarget} from '@/src/platform/offscreen/extensionPageMessaging';
import {createOffscreenMessageListener} from './messageRouter';
import {parseSelectionTtsRoute} from '@/src/features/selection-translation/protocol';
import {createCoalescedDownloadNotifier, createDownloadProgressPublisher, DOWNLOAD_PROGRESS_MESSAGE, LOCAL_TTS_DOWNLOAD_ID, ocrLanguageDownloadId, videoModelDownloadId} from '@/src/core/download/progress';
import {LOCAL_MEDIA_BINARY_CHANNEL_NAME, normalizeVideoLocalTranscriptionModel, type LocalMediaBinaryChannelMessage} from '@/src/features/video-subtitle/transcription';
import {createReadAlongStreamPlayer, createSelectionTtsPlayer, ProgressiveLocalTtsPlayer, type ReadAlongAudioContextPort} from './ttsPlayback';
import type {ReadAlongPortEvent} from '@/src/core/messaging/offscreen';
import type {ChromeTranslationEnvironment} from './translation';

type ImageTranslationModule = typeof import('./imageTranslation');
type EdgeHardwareProbeModule = typeof import('@/src/platform/browser/edgeHardwareProbe');
type ChromeTranslationModule = typeof import('./translation');
type LocalTranslationModule = typeof import('@/src/features/local-translation/offscreen/translation');
type ReadingAnnotationRuntime = ReturnType<typeof import('@/src/features/video-subtitle/offscreen/readingAnnotation').createReadingAnnotationRuntime>;
type VideoTranscriptionModule = typeof import('@/src/features/video-subtitle/offscreen/transcription');
type DirectMediaSourceModule = typeof import('@/src/features/video-subtitle/offscreen/directMediaSource');
type VideoModelCacheModule = typeof import('@/src/features/video-subtitle/offscreen/modelCache');
type LocalTtsModule = typeof import('@/src/features/local-tts/offscreen/tts');

const DIRECT_MEDIA_STREAM_CHANNEL_NAME = 'fluentread-direct-media-stream-v1';

type NativeBase64Decoder = (encoded: string) => Uint8Array;

/** 优先使用原生 Uint8Array.fromBase64 一次解码，缺失时回退共享 base64ToBytes；两条路径对合法输入产出相同字节。 */
export function createAudioBase64Decoder(
    nativeDecoder: unknown = (Uint8Array as unknown as {fromBase64?: unknown}).fromBase64,
): (audioBase64: string) => Uint8Array {
    if (typeof nativeDecoder !== 'function') return base64ToBytes;
    const decode = nativeDecoder as NativeBase64Decoder;
    return (audioBase64) => decode.call(Uint8Array, audioBase64);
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

const VIDEO_AI_KEEP_ALIVE_INTERVAL_MS = 15_000;
const VIDEO_AI_KEEP_ALIVE_ID = 'video-ai-keepalive';

/** 在无下载字节的预热/转写期间周期性向后台发保活心跳，避免 MV3 Service Worker 5 分钟空闲被硬杀。 */
export function createVideoAiKeepAlive(
    send: () => void,
    intervalMs = VIDEO_AI_KEEP_ALIVE_INTERVAL_MS,
): {track<T>(run: () => Promise<T>): Promise<T>; dispose(): void} {
    let active = 0;
    let timer: ReturnType<typeof setInterval> | undefined;
    let disposed = false;
    const stop = () => {
        if (timer !== undefined) {
            clearInterval(timer);
            timer = undefined;
        }
    };
    const start = () => {
        if (disposed || timer !== undefined) return;
        timer = setInterval(() => {
            try { send(); } catch { /* 已失效的 runtime 无需中断推理。 */ }
        }, intervalMs);
    };
    return {
        async track(run) {
            active += 1;
            start();
            try {
                return await run();
            } finally {
                active -= 1;
                if (active <= 0) {
                    active = 0;
                    stop();
                }
            }
        },
        dispose() {
            disposed = true;
            active = 0;
            stop();
        },
    };
}

function applyMirrorProbes(probes: readonly EdgeMirrorProbeResult[]): void {
    if (probes.length === 0) return;
    recordMirrorProbeResults(probes);
    const reachableSlowestFirst = probes
        .filter(item => item.reachable && item.latencyMs !== null)
        .sort((left, right) => right.latencyMs! - left.latencyMs!);
    for (const item of reachableSlowestFirst) rememberPreferredMirrorOrigin(item.origin);
    for (const item of probes) {
        if (!item.reachable && item.error !== 'aborted') demoteMirrorOrigin(item.origin);
    }
}

/** 组装 Offscreen 的实验 API、Audio/Blob 与按需动态加载的离屏能力。 */
export function startOffscreenApp(): void {
    const runtime = browserCapabilities.browser === 'safari' || browserCapabilities.browser === 'firefox'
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
    // 下载管理器只在本地翻译模块首次加载时创建，其状态变化通知随模块一起接入，未使用本地翻译时不解析该链路。
    const localTranslation = createLazyLoader<LocalTranslationModule>(
        async () => {
            const mod = await import('@/src/features/local-translation/offscreen/translation');
            mod.configureLocalTranslationDownloadNotifications(downloadNotifications.notify);
            return mod;
        },
        (mod) => mod.disposeLocalTranslationWorker(),
    );
    const loadLocalTranslation = (): Promise<LocalTranslationModule> | LocalTranslationModule =>
        localTranslation.getLoaded() ?? localTranslation.load();
    const chromeTranslation = createLazyLoader<ChromeTranslationModule>(
        () => import('./translation'),
        (mod) => mod.disposeChromeTranslationModels(self as ChromeTranslationEnvironment),
    );
    const hardwareProbe = createLazyLoader<EdgeHardwareProbeModule>(
        () => import('@/src/platform/browser/edgeHardwareProbe'),
    );
    const readStorageEstimate = async (): Promise<{quota?: number; usage?: number} | null> => {
        const estimate = await navigator.storage?.estimate?.().catch(() => undefined);
        return estimate ? {quota: estimate.quota, usage: estimate.usage} : null;
    };
    // 离屏页面不能直接写扩展存储；进度交给后台转存，设置页与网页内界面再从存储变化事件读取。
    // 15 秒心跳在连接等待或磁盘落盘停顿期维持 MV3 Service Worker 活跃并刷新存储时间戳。
    const downloads = createDownloadProgressPublisher((message) => {
        runtime.sendMessage(message, () => void runtime.lastError);
    }, {heartbeatIntervalMs: 15_000});
    const OFFSCREEN_KEEP_ALIVE_INTERVAL_MS = 15_000;
    let activeImageOps = 0;
    let activeVideoOps = 0;
    let sharedKeepAliveTimer: ReturnType<typeof setInterval> | undefined;
    let runtimeDisposed = false;
    const stopSharedKeepAlive = () => {
        if (sharedKeepAliveTimer !== undefined) {
            clearInterval(sharedKeepAliveTimer);
            sharedKeepAliveTimer = undefined;
        }
    };
    const emitSharedKeepAlive = () => {
        try {
            if (activeVideoOps > 0) {
                runtime.sendMessage({type: DOWNLOAD_PROGRESS_MESSAGE, id: VIDEO_AI_KEEP_ALIVE_ID}, () => void runtime.lastError);
            } else if (activeImageOps > 0) {
                runtime.sendMessage({type: 'fluentReadOffscreenKeepAlive'}, () => void runtime.lastError);
            }
        } catch { /* 已失效的 runtime 忽略心跳。 */ }
    };
    const startSharedKeepAlive = () => {
        if (!runtimeDisposed && sharedKeepAliveTimer === undefined) {
            sharedKeepAliveTimer = setInterval(emitSharedKeepAlive, OFFSCREEN_KEEP_ALIVE_INTERVAL_MS);
        }
    };
    const withImageKeepAlive = async <T>(operation: () => Promise<T>): Promise<T> => {
        activeImageOps++;
        startSharedKeepAlive();
        try {
            return await operation();
        } finally {
            activeImageOps = Math.max(0, activeImageOps - 1);
            if (activeImageOps === 0 && activeVideoOps === 0) stopSharedKeepAlive();
        }
    };
    const videoAiKeepAlive = {
        async track<T>(run: () => Promise<T>): Promise<T> {
            activeVideoOps++;
            startSharedKeepAlive();
            try {
                return await run();
            } finally {
                activeVideoOps = Math.max(0, activeVideoOps - 1);
                if (activeImageOps === 0 && activeVideoOps === 0) stopSharedKeepAlive();
            }
        },
        dispose() {
            activeVideoOps = 0;
            if (activeImageOps === 0) stopSharedKeepAlive();
        },
    };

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
    let closeLocalMediaBootstrap: (() => void) | undefined;
    const MAX_BOOTSTRAP_PONGS = 32;
    const pendingBootstrapPongs = new Set<string>();
    const videoTranscription = createLazyLoader<VideoTranscriptionModule>(
        async () => {
            const mod = await import('@/src/features/video-subtitle/offscreen/transcription');
            mod.installLocalMediaBinaryChannel();
            closeLocalMediaBootstrap?.();
            return mod;
        },
        (mod) => {
            mod.disposeLocalMediaBinaryChannel();
            if ('disposeLocalVideoTranscriber' in mod) mod.disposeLocalVideoTranscriber();
        },
    );
    if (typeof BroadcastChannel !== 'undefined') {
        const bootstrapChannel = new BroadcastChannel(LOCAL_MEDIA_BINARY_CHANNEL_NAME);
        let bootstrapClosed = false;
        closeLocalMediaBootstrap = () => {
            if (bootstrapClosed) return;
            bootstrapClosed = true;
            bootstrapChannel.onmessage = null;
            for (const requestId of pendingBootstrapPongs) {
                try {
                    bootstrapChannel.postMessage({kind: 'pong', requestId} satisfies LocalMediaBinaryChannelMessage);
                } catch { /* 发送端已关闭时忽略迟到 pong。 */ }
            }
            pendingBootstrapPongs.clear();
            bootstrapChannel.close();
        };
        bootstrapChannel.onmessage = (event: MessageEvent<unknown>) => {
            const data = event.data as Partial<LocalMediaBinaryChannelMessage> | null;
            if (!data || data.kind !== 'ping' || typeof data.requestId !== 'string') return;
            if (!pendingBootstrapPongs.has(data.requestId)) {
                if (pendingBootstrapPongs.size >= MAX_BOOTSTRAP_PONGS) {
                    pendingBootstrapPongs.delete(pendingBootstrapPongs.values().next().value!);
                }
                pendingBootstrapPongs.add(data.requestId);
            }
            void videoTranscription.load().catch((error) => {
                console.warn('[FluentRead] 视频转写模块引导加载失败', error);
                pendingBootstrapPongs.clear();
            });
        };
    }
    let closeDirectMediaBootstrap: (() => void) | undefined;
    const pendingDirectMediaPongs = new Set<string>();
    const createDirectMediaTranscribeWindow = () => async (
        window: {readonly pcm: Float32Array},
        request: {readonly streamId: string; readonly model?: string; readonly sourceLanguage?: string},
        signal: AbortSignal,
    ) => {
        if (signal.aborted) {
            throw new DOMException('Streaming ASR aborted', 'AbortError');
        }
        const transcriptionMod = await videoTranscription.load();
        const streamId = request.streamId;
        const onAbort = () => {
            void transcriptionMod.cancelLocalVideoTranscription(streamId, 'cancel');
        };
        signal.addEventListener('abort', onAbort, {once: true});
        try {
            return await videoAiKeepAlive.track(() => transcriptionMod.transcribeLocalVideoAudio({
                streamId,
                model: request.model,
                sourceLanguage: request.sourceLanguage,
                audioFloat32: window.pcm,
            }));
        } finally {
            signal.removeEventListener('abort', onAbort);
        }
    };
    const directMediaSource = createLazyLoader<DirectMediaSourceModule>(
        async () => {
            const mod = await import('@/src/features/video-subtitle/offscreen/directMediaSource');
            mod.installDirectMediaStreamChannel(undefined, {
                transcribeWindow: createDirectMediaTranscribeWindow(),
            });
            closeDirectMediaBootstrap?.();
            return mod;
        },
        (mod) => { mod.disposeDirectMediaStreamChannel(); },
    );
    if (typeof BroadcastChannel !== 'undefined') {
        const directBootstrapChannel = new BroadcastChannel(DIRECT_MEDIA_STREAM_CHANNEL_NAME);
        let directBootstrapClosed = false;
        closeDirectMediaBootstrap = () => {
            if (directBootstrapClosed) return;
            directBootstrapClosed = true;
            directBootstrapChannel.onmessage = null;
            for (const requestId of pendingDirectMediaPongs) {
                try {
                    directBootstrapChannel.postMessage({kind: 'stream-blob-pong', requestId});
                } catch { /* 发送端已关闭时忽略迟到 pong。 */ }
            }
            pendingDirectMediaPongs.clear();
            directBootstrapChannel.close();
        };
        directBootstrapChannel.onmessage = (event: MessageEvent<unknown>) => {
            const data = event.data as {kind?: unknown; requestId?: unknown} | null;
            if (!data || data.kind !== 'stream-blob-ping' || typeof data.requestId !== 'string') return;
            if (!pendingDirectMediaPongs.has(data.requestId)) {
                if (pendingDirectMediaPongs.size >= MAX_BOOTSTRAP_PONGS) {
                    pendingDirectMediaPongs.delete(pendingDirectMediaPongs.values().next().value!);
                }
                pendingDirectMediaPongs.add(data.requestId);
            }
            void directMediaSource.load().catch((error) => {
                console.warn('[FluentRead] 直连媒体流模块引导加载失败', error);
                pendingDirectMediaPongs.clear();
            });
        };
    }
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
        decodeBase64: createAudioBase64Decoder(),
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
    const progressiveTtsPlayer = new ProgressiveLocalTtsPlayer({
        createAudioContext: () => new AudioContext() as unknown as ReadAlongAudioContextPort,
        onState: (state) => {
            void runtime.sendMessage({type: 'selectionTtsPlaybackState', state}, () => { void runtime.lastError; });
        },
    });
    const listener = createOffscreenMessageListener({
        runtimeId: chrome.runtime.id,
        readingAnnotation: {
            annotate: async (input, signal) => (await readingAnnotation.load()).annotate(input, signal),
            annotateBatch: async (items, signal) => (await readingAnnotation.load()).annotateBatch(items, signal),
        },
        translate: async (data, signal) =>
            (chromeTranslation.getLoaded() ?? await chromeTranslation.load()).translateWithChromeApi(data, self as ChromeTranslationEnvironment, signal),
        translateBatch: async (items, signal, options) =>
            (chromeTranslation.getLoaded() ?? await chromeTranslation.load()).translateBatchWithChromeApi(items, self as ChromeTranslationEnvironment, signal, options),
        ttsPlayer,
        readAlongPlayer,
        progressiveTtsPlayer,
        translateImage: (image, sourceLanguage, title, signal, requestId, manga, ocrEngine, mangaViewport, inferenceBackend, preferRenderPlan) =>
            withImageKeepAlive(async () => (await imageTranslation.load()).translateImageInOffscreen(
                image, sourceLanguage, title, signal, requestId, manga, ocrEngine, mangaViewport, inferenceBackend,
                preferRenderPlan === undefined ? undefined : {preferRenderPlan},
            )),
        renderPreRecognizedImage: (input) => withImageKeepAlive(async () => (await imageTranslation.load()).renderPreRecognizedImageInOffscreen(input)),
        translateArea: (...args) => withImageKeepAlive(async () => (await imageTranslation.load()).translateAreaInOffscreen(...args)),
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
            transcribe: (request) => videoAiKeepAlive.track(async () => (await videoTranscription.load()).transcribeLocalVideoAudio(request)),
            streamDirectMedia: async (request, signal) => {
                const [directMod, orchestratorMod] = await Promise.all([
                    import('@/src/features/video-subtitle/offscreen/directMediaSource'),
                    import('@/src/features/video-subtitle/offscreen/streamingAsrOrchestrator'),
                ]);
                const common = {
                    ...(request.seekToMs !== undefined ? {seekToMs: request.seekToMs} : {}),
                    ...(request.firstWindowMs !== undefined ? {firstWindowMs: request.firstWindowMs} : {}),
                    ...(request.windowMs !== undefined ? {windowMs: request.windowMs} : {}),
                    ...(request.overlapMs !== undefined ? {overlapMs: request.overlapMs} : {}),
                    ...(request.expectedDurationMs !== undefined ? {expectedDurationMs: request.expectedDurationMs} : {}),
                    ...(request.probeSubtitles !== undefined ? {probeSubtitles: request.probeSubtitles} : {}),
                };
                const mediaRequest = request.kind === 'bilibili-dash'
                    ? {
                        kind: 'bilibili-dash' as const,
                        candidateUrls: request.candidateUrls ?? [],
                        ...(request.dnrAvailable !== undefined ? {dnrAvailable: request.dnrAvailable} : {}),
                        ...common,
                    }
                    : request.kind === 'hls'
                        ? {
                            kind: 'hls' as const,
                            url: request.url ?? '',
                            ...(request.candidateUrls !== undefined ? {candidateUrls: request.candidateUrls} : {}),
                            ...common,
                        }
                        : {
                            kind: 'url' as const,
                            url: request.url ?? '',
                            ...(request.headers !== undefined ? {headers: request.headers} : {}),
                            ...common,
                        };
                return orchestratorMod.runDirectMediaStreamingAsr({
                    streamId: request.workerStreamId,
                    ...(request.model !== undefined ? {model: request.model} : {}),
                    ...(request.sourceLanguage !== undefined ? {sourceLanguage: request.sourceLanguage} : {}),
                    ...(request.enableVad !== undefined ? {enableVad: request.enableVad} : {}),
                    signal,
                    transcribeWindow: createDirectMediaTranscribeWindow(),
                    onCueDelta: (delta) => {
                        try {
                            runtime.sendMessage({
                                type: 'fluentReadDirectMediaCueDeltaRelay',
                                workerStreamId: request.workerStreamId,
                                targetTabId: request.targetTabId,
                                ...(request.targetFrameId !== undefined ? {targetFrameId: request.targetFrameId} : {}),
                                streamId: request.streamId,
                                generation: request.generation,
                                delta,
                            }, () => {
                                try { void runtime.lastError; } catch { /* 已失效的 runtime 无需再次通知。 */ }
                            });
                        } catch { /* 已失效的 runtime 无需中断流式处理。 */ }
                    },
                    runPipelined: (pipelinedOpts) => directMod.streamDirectMediaPipelined(mediaRequest, pipelinedOpts),
                });
            },
            // 预热只加载已缓存的模型；只有预下载才有网络进度可发布，两者均需 15 秒保活维持 MV3 SW 活跃。
            prepare: (request) => request.keepWarm === true
                ? videoAiKeepAlive.track(() => loadVideoTranscriptionForPrepare(request.model).then((mod) => mod.prepareLocalVideoTranscriptionModel(request.model, {keepWarm: true, streamId: request.streamId})))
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
            translate: async (request, signal, onModelLoad) => (await loadLocalTranslation()).translateLocalText(request, signal, onModelLoad),
            translateBatch: async (items, options) => (await loadLocalTranslation()).translateLocalBatch(items, options),
            prepare: async (request) => {
                const mod = await loadLocalTranslation();
                const options = request.preference || request.mirrorUrl ? {
                    ...(request.preference ? {preference: request.preference} : {}),
                    ...(request.mirrorUrl ? {mirrorUrl: request.mirrorUrl} : {}),
                } : undefined;
                return options ? mod.prepareLocalTranslationModel(request.model, options) : mod.prepareLocalTranslationModel(request.model);
            },
            pause: async (request) => (await loadLocalTranslation()).pauseLocalTranslationModelDownload(request.model),
            status: async () => (await loadLocalTranslation()).getLocalTranslationModelStatus(),
            removeModel: async request => (await loadLocalTranslation()).removeLocalTranslationModel(request.model),
        },
        localTts: {
            synthesize: async (request, signal) => (await localTts.load()).synthesizeLocalTts(
                request.text,
                request.language,
                request.voice,
                signal,
                request.speed,
            ),
            synthesizeStream: async (request, onChunk, signal) => (await localTts.load()).synthesizeLocalTtsStream(
                request,
                onChunk,
                signal,
            ),
            synthesizeWavStream: async (request, onChunk, signal) => (await localTts.load()).synthesizeLocalTtsWavStream(
                request.text,
                request.language,
                request.voice,
                onChunk,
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
            probeHardware: async (forceRefresh) => (await hardwareProbe.load()).probeEdgeHardwareCapabilities({forceRefresh}),
            estimateStorage: readStorageEstimate,
            collectOverview: async ({forceRefresh}) => {
                const readLocalOcrOverview = async (): Promise<Record<string, unknown>> => {
                    const loadedImage = imageTranslation.getLoaded();
                    if (loadedImage) {
                        return {
                            ...await loadedImage.mangaOcrModelStatus(loadedImage.mangaInferenceClient.getDownloadState()),
                            inference: loadedImage.mangaInferenceClient.getDiagnostics(),
                        };
                    }
                    const {mangaOcrModelStatus} = await import('@/src/features/image-translation/runtime/offscreen/mangaOcrAssets');
                    return {...await mangaOcrModelStatus()};
                };
                const readLocalTtsOverview = async () => {
                    const loadedTts = localTts.getLoaded();
                    if (loadedTts) return loadedTts.getLocalTtsModelStatus();
                    const [
                        {isLocalTtsModelCached},
                        {LOCAL_TTS_MODEL, LOCAL_TTS_MODEL_DTYPE, LOCAL_TTS_MODEL_ID, LOCAL_TTS_MODEL_REVISION},
                    ] = await Promise.all([
                        import('@/src/features/local-tts/offscreen/modelCache'),
                        import('@/src/core/config/localTts'),
                    ]);
                    return {
                        models: [{
                            model: LOCAL_TTS_MODEL_ID,
                            downloaded: await isLocalTtsModelCached(),
                            downloadSizeMb: LOCAL_TTS_MODEL.downloadSizeMb,
                            dtype: LOCAL_TTS_MODEL_DTYPE,
                            revision: LOCAL_TTS_MODEL_REVISION,
                        }],
                    };
                };
                const readLocalTranslationOverview = async () => {
                    const loadedTranslation = localTranslation.getLoaded();
                    if (loadedTranslation) return loadedTranslation.getLocalTranslationModelStatus();
                    const {LOCAL_TRANSLATION_MODELS} = await import('@/src/core/config/localTranslation');
                    const cacheName = 'fluent-read-local-models-v2';
                    const stateUrl = 'https://fluentread.invalid/local-translation-downloads-v2';
                    let tasks: import('@/src/core/config/localTranslation').LocalTranslationDownloadState[] = [];
                    if (typeof caches !== 'undefined' && await caches.has(cacheName).catch(() => false)) {
                        const cache = await caches.open(cacheName);
                        const response = await cache.match(stateUrl);
                        const saved = await response?.json().catch(() => undefined) as {
                            version?: number;
                            tasks?: import('@/src/core/config/localTranslation').LocalTranslationDownloadState[];
                        } | undefined;
                        if (saved?.version === 2 && Array.isArray(saved.tasks)) {
                            tasks = saved.tasks.map(({model, phase, downloadedBytes, totalBytes, bytesPerSecond, updatedAt, error}) => ({
                                model, phase, downloadedBytes, totalBytes, bytesPerSecond, updatedAt,
                                ...(error ? {error} : {}),
                            }));
                        }
                    }
                    return {
                        version: 2 as const,
                        tasks,
                        models: LOCAL_TRANSLATION_MODELS.map((item) => ({
                            model: item.value,
                            downloaded: tasks.some((task) => task.model === item.value && task.phase === 'ready'),
                            downloadSizeMb: item.downloadSizeMb,
                        })),
                    };
                };
                const [hardware, estimate, localTranslationStatus, localOcrStatus, localTtsStatus] = await Promise.all([
                    hardwareProbe.load().then(mod => mod.probeEdgeHardwareCapabilities({forceRefresh})).catch(() => null),
                    readStorageEstimate(),
                    readLocalTranslationOverview().catch(() => null),
                    readLocalOcrOverview().catch(() => null),
                    readLocalTtsOverview().catch(() => null),
                ]);
                return {
                    hardware,
                    estimate,
                    localTranslation: localTranslationStatus,
                    localOcr: localOcrStatus,
                    localTts: localTtsStatus,
                };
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
                applyMirrorProbes(probes);
                imageTranslation.getLoaded()?.mangaInferenceClient.syncMirrorState({preference, customMirrorUrl, probes});
            },
            // 文档重建后内存测速表为空时才采用后台快照携带的测速结果，不覆盖本文档或 Worker 下载失败后更新的会话降权。
            seedMirrorState: ({preference, customMirrorUrl, probes}) => {
                setSharedModelMirrorPreferences({preference, customMirrorUrl});
                const seeded = getCachedMirrorProbeResults().length === 0 && probes.length > 0;
                if (seeded) applyMirrorProbes(probes);
                imageTranslation.getLoaded()?.mangaInferenceClient.syncMirrorState({
                    preference,
                    customMirrorUrl,
                    probes: seeded ? getCachedMirrorProbeResults() : [],
                });
            },
        },
    });

    chrome.runtime.onMessage.addListener(listener);
    const removePageListener = browserCapabilities.browser === 'safari' || browserCapabilities.browser === 'firefox'
        ? installExtensionPageMessageListener(window as unknown as ExtensionPageMessageTarget, listener)
        : undefined;
    try {
        runtime.sendMessage({type: OFFSCREEN_BOOTSTRAPPED_MESSAGE_TYPE}, () => {
            try { void runtime.lastError; } catch { /* 后台尚未挂载握手监听时忽略。 */ }
        });
    } catch { /* 忽略启动就绪通知异常。 */ }
    window.addEventListener('pagehide', () => {
        runtimeDisposed = true;
        activeImageOps = 0;
        activeVideoOps = 0;
        stopSharedKeepAlive();
        chrome.runtime.onMessage.removeListener?.(listener);
        removePageListener?.();
        listener.dispose();
        downloads.dispose();
        videoAiKeepAlive.dispose();
        downloadNotifications.dispose();
        readingAnnotation.dispose();
        ttsPlayer.dispose();
        readAlongPlayer.dispose();
        progressiveTtsPlayer.dispose();
        chromeTranslation.dispose();
        hardwareProbe.dispose();
        imageTranslation.dispose();
        localTranslation.dispose();
        localTts.dispose();
        videoTranscription.dispose();
        closeLocalMediaBootstrap?.();
        directMediaSource.dispose();
        closeDirectMediaBootstrap?.();
        videoModelCache.dispose();
        sharedLocalModelResidency.reset();
    }, {once: true});
}
