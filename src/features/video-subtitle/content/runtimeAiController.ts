/**
 * @file src/features/video-subtitle/content/runtimeAiController.ts
 * 文件职责：封装 X 与 HTML 媒体页面的本地 AI 字幕状态、模型选择/下载菜单、缓存恢复会话与按需加载的完整采集控制器。
 * 主要内容：常驻轻量级请求代际、转录缓存客户端、subtitleSession、modelSetup 与 modelMenu；仅在缓存命中或用户主动触发生成时动态导入 videoAiCaptureFactory.ts，避免 YouTube 及未启用 AI 字幕的媒体页面承担重型采集与流式转写代码；在换媒体、改语言/模型/提供方或销毁时作废旧会话资格并释放资源。
 * 模块边界：不直接操作字幕面板 DOM 或翻译缓存队列，仅通过注入端口通知 runtime.ts 刷新轨道、同步原生源与更新菜单。
 */
import {NATIVE_QWEN_ASR_MODEL} from '@/src/core/messaging/video';
import {videoModelDownloadId} from '@/src/core/download/progress';
import type {Config} from '@/src/core/config/model';
import {browserCapabilities} from '@/src/platform/browser/capabilities';
import {sendRuntimeMessage} from '@/src/platform/browser/runtimeMessages';
import {watchContentDownloadProgress} from '@/src/platform/storage/downloadProgress';
import {normalizeVideoAiRecognitionMetadata, normalizeVideoLocalTranscriptionModel} from '@/src/features/video-subtitle/transcription';
import type {VideoAiSubtitleCacheSource} from '../transcriptionCache';
import {sendVideoSubtitleRequest} from './backgroundClient';
import {formatVideoAiModelDownloadError} from './playerMenu';
import {getVideoUiLanguage} from './ui';
import {
    getVideoTranscriptionCacheRequest,
    VideoTranscriptionCacheClient,
    type VideoMediaSwitchGuard,
} from './transcriptionCacheClient';
import type {VideoAiAudioChunk, VideoAiFullCapturePhase, VideoAiFullCaptureProgress, VideoAiTranscriptionResult} from './video-ai/fullCapture';
import type {VideoAiStabilizedCue} from './video-ai/streamingTranscript';
import {createVideoAiModelMenu} from './video-ai/modelMenu';
import {createVideoAiModelSetup, type VideoAiModelSetup} from './video-ai/modelSetup';
import {VideoAiRequestSession} from './video-ai/requestSession';
import {VideoAiSubtitleSession} from './video-ai/subtitleSession';
import type {ResolveWebDirectMediaOptions} from './video-ai/webStreamAudio';
import type {VideoAiCaptureBundleOptions, VideoAiCaptureToolkit} from './videoAiCaptureFactory';
import type {VideoSubtitleCue} from './youtubeSubtitleData';

export interface RuntimeAiMenuState {
    fullActive: boolean;
    phase: VideoAiFullCapturePhase;
    progress: VideoAiFullCaptureProgress;
    error: string;
    cuesLength: number;
    provider: Config['videoTranscriptionProvider'];
    model: ReturnType<typeof normalizeVideoLocalTranscriptionModel>;
    isRestored: boolean;
    isRestoring: boolean;
    finishPlaybackCapture: () => boolean;
}

export interface RuntimeAiControllerPorts {
    cfg: Config;
    dead: () => boolean;
    isMedia: () => boolean;
    isX: () => boolean;
    isHtml: () => boolean;
    canRead: () => boolean;
    video: () => HTMLMediaElement | null;
    id: () => VideoAiSubtitleCacheSource | null;
    href: () => string;
    pageKey: () => string;
    guard: VideoMediaSwitchGuard;
    hasTracks: () => boolean;
    hasCue: () => boolean;
    hasSidecar: () => boolean;
    replay: () => void;
    resolveX: (video: HTMLMediaElement, signal: AbortSignal, source: VideoAiSubtitleCacheSource | undefined) => ReturnType<NonNullable<ResolveWebDirectMediaOptions['resolveXDescriptor']>>;
    readX: (video: HTMLMediaElement, signal: AbortSignal, source: VideoAiSubtitleCacheSource | undefined) => Promise<Float32Array | null>;
    localAi?: () => boolean;
    worklet: () => string;
    msgTarget: () => VideoAiCaptureBundleOptions['messageTarget'];
    persist: (patch: Partial<Config>) => void;
    resetTrack: () => void;
    publish: (cues: VideoSubtitleCue[], language: string) => void;
    onChange: () => void;
    onUi: () => void;
    send?: typeof sendRuntimeMessage;
    load?: () => Promise<{createVideoAiCaptureToolkit: (options: VideoAiCaptureBundleOptions) => VideoAiCaptureToolkit}>;
    watch?: (model: ReturnType<typeof normalizeVideoLocalTranscriptionModel>, listener: Parameters<typeof watchContentDownloadProgress>[1]) => () => void;
}

export interface RuntimeAiController {
    readonly modelSetup: VideoAiModelSetup;
    readonly modelMenu: ReturnType<typeof createVideoAiModelMenu>;
    act(): boolean;
    ph(): VideoAiFullCapturePhase;
    prog(): VideoAiFullCaptureProgress;
    cues(): VideoSubtitleCue[];
    lang(): string;
    menu(): RuntimeAiMenuState;
    start(): boolean;
    stop(): void;
    restore(): Promise<boolean>;
    inv(): void;
    updId(): void;
    persist(): void;
    clear(): void;
    onCfg(nextConfig: Config, languageChanged: boolean, mediaPage: boolean): void;
    onOff(): void;
    destroy(): void;
}

const createIdleProgress = (
    phase: VideoAiFullCapturePhase = 'idle',
    captureMode?: VideoAiFullCaptureProgress['captureMode'],
): VideoAiFullCaptureProgress => ({
    phase,
    captureMode,
    progress: 0,
    capturedMs: 0,
    durationMs: 0,
    transcribedMs: 0,
    windowIndex: 0,
    windowCount: 0,
});

/** 创建管理本地 AI 字幕会话与按需采集工厂的运行时控制器。 */
export function createVideoRuntimeAiController(ports: RuntimeAiControllerPorts): RuntimeAiController {
    const {
        cfg, dead, isMedia, isX, isHtml, canRead, video: getVideo, id: getId, href, pageKey, guard,
        hasTracks, hasCue, hasSidecar, replay, resolveX, readX, localAi, worklet, msgTarget,
        persist, resetTrack, publish, onChange, onUi,
    } = ports;
    const send = ports.send ?? sendRuntimeMessage;
    const loadToolkit = ports.load ?? (() => import('./videoAiCaptureFactory'));
    const watchDownload = ports.watch ?? ((model, listener) =>
        watchContentDownloadProgress(videoModelDownloadId(model), listener));

    let toolkit: VideoAiCaptureToolkit | null = null;
    let toolkitPromise: Promise<VideoAiCaptureToolkit> | null = null;
    let startToken = 0;
    let pendingStart = false;
    let aiFullPhase: VideoAiFullCapturePhase = 'idle';
    let aiFullProgress: VideoAiFullCaptureProgress = createIdleProgress();
    let aiCaptureError = '';
    let prepareFailure: {sessionId: number; message: string} | null = null;
    let aiCues: VideoSubtitleCue[] = [];
    let regenerateAiRequested = false;
    const normModel = (c = cfg) => normalizeVideoLocalTranscriptionModel(c.videoLocalModel);
    const getProv = () => cfg.videoTranscriptionProvider;
    const getBase = () => cfg.videoNativeAsrBaseUrl;
    const ctrl = () => toolkit?.controller;
    const clrAi = () => guard.clearAiSession();
    const isCurMedia = () => guard.isCurrentAiMedia(getVideo());
    let activeAiModel = normModel();
    let activeAiProvider = getProv();
    let activeNativeBaseUrl = getBase();
    let activeVideoLanguage = cfg.videoSourceLanguage;
    const syncActive = (c = cfg) => {
        activeAiModel = normModel(c);
        activeAiProvider = c.videoTranscriptionProvider;
        activeNativeBaseUrl = c.videoNativeAsrBaseUrl;
    };

    const activeRecognitionModel = () => activeAiProvider === 'native-qwen' ? NATIVE_QWEN_ASR_MODEL : activeAiModel;
    const aiStreamId = typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `video-ai-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const aiRequests = new VideoAiRequestSession(aiStreamId);
    const transcriptCache = new VideoTranscriptionCacheClient(send);

    const isActive = () => pendingStart || ctrl()?.isActive() === true;
    const isCurrentAiCaptureSession = (sessionId: number) =>
        !dead() && isCurMedia() && ctrl()?.isRequested() === true && ctrl()!.getSessionId() === sessionId;

    const currentCacheRequest = () => {
        const request = getVideoTranscriptionCacheRequest(
            getVideo(), activeRecognitionModel(), activeVideoLanguage, href(), getId(),
        );
        return request ? {
            ...request,
            provider: activeAiProvider,
            ...(activeAiProvider === 'native-qwen' ? {nativeBaseUrl: activeNativeBaseUrl} : {}),
        } : null;
    };

    const resetAiSubtitleCues = () => { aiCues = []; resetTrack(); };
    const setIdleState = () => { aiFullPhase = 'idle'; aiFullProgress = createIdleProgress(); onChange(); };

    const publishAiSubtitleCues = (cues: VideoSubtitleCue[]) => {
        aiCues = cues;
        aiCaptureError = '';
        publish(cues, activeVideoLanguage);
    };

    const transcribeAiAudioChunk = async (chunk: VideoAiAudioChunk): Promise<VideoAiTranscriptionResult> => {
        const identity = aiRequests.read(chunk.sessionId);
        if (chunk.pcm.length === 0 || !identity || !isCurrentAiCaptureSession(chunk.sessionId) || !toolkit) return {skipped: true};
        const response = await sendVideoSubtitleRequest(send, {
            type: 'fluentReadTranscribeLocalVideoAudio',
            ...identity,
            audioPcm16Base64: toolkit.encodePcm16Base64(chunk.pcm),
        });
        if (!isCurrentAiCaptureSession(chunk.sessionId)) return {skipped: true};
        if (!response?.success) throw new Error(response?.error || 'AI 字幕接口没有返回文字');
        const out: Record<string, unknown> = {...normalizeVideoAiRecognitionMetadata(response)};
        for (const k of ['provider', 'timingSource', 'text', 'segments', 'skipped', 'model', 'backend', 'gpuInfo', 'decodeMs', 'inferenceMs', 'audioDurationMs', 'threads', 'dtype'] as const) {
            out[k] = response[k];
        }
        return out as VideoAiTranscriptionResult;
    };

    const prepareAiTranscription = (sessionId: number) => {
        prepareFailure = null;
        const identity = aiRequests.start(sessionId, activeRecognitionModel(), activeVideoLanguage,
            {provider: activeAiProvider, nativeBaseUrl: activeNativeBaseUrl});
        if (identity) {
            void sendVideoSubtitleRequest(send, {type: 'fluentReadPrepareLocalVideoModel', ...identity, keepWarm: true})
                .then(response => {
                    if (response?.success === false && isCurrentAiCaptureSession(sessionId)) {
                        const message = typeof response.error === 'string' && response.error.trim()
                            ? response.error.trim()
                            : '本地 AI 模型准备失败，请重试';
                        prepareFailure = {sessionId, message};
                        console.warn('[FluentRead] 本地 AI 模型预热返回失败', message);
                    }
                })
                .catch(error => {
                    if (isCurrentAiCaptureSession(sessionId)) {
                        const message = error instanceof Error && error.message.trim()
                            ? error.message.trim()
                            : '本地 AI 模型准备失败，请重试';
                        prepareFailure = {sessionId, message};
                        console.warn('[FluentRead] 本地 AI 模型预热失败', error);
                    }
                });
        }
    };

    const cancelAiTranscription = (sessionId: number, reason: string) => {
        const identity = aiRequests.read(sessionId);
        if (identity) {
            void sendVideoSubtitleRequest(send, {type: 'fluentReadCancelLocalVideoTranscription', ...identity, reason}).catch(() => undefined);
        }
    };

    const setAiFullProgress = (progress: Partial<VideoAiFullCaptureProgress>) => {
        aiFullProgress = {...aiFullProgress, ...progress};
        aiFullPhase = aiFullProgress.phase;
        onUi();
    };

    const prepareFullAiCues = async (cues: VideoAiStabilizedCue[], sessionId: number): Promise<void> => {
        const normalizedCues = toolkit!.finalizeCuesForPlayback(cues);
        if (!isCurrentAiCaptureSession(sessionId)) throw new Error('本地视频完整 AI 字幕已取消');
        if (aiFullProgress.captureMode !== 'playback') aiSubtitleSession.persistCompleted(normalizedCues);
        publishAiSubtitleCues(normalizedCues);
    };

    const handleCaptureError = (error: Error) => {
        if (dead() || !isCurMedia()) return;
        const sessionPrepareMessage = prepareFailure !== null && prepareFailure.sessionId === ctrl()?.getSessionId()
            ? prepareFailure.message
            : '';
        prepareFailure = null;
        clrAi();
        resetAiSubtitleCues();
        aiSubtitleSession.reset();
        aiFullPhase = 'error';
        aiFullProgress = {...aiFullProgress, phase: 'error', progress: 0};
        aiCaptureError = /generation 已取消/.test(error.message)
            ? (sessionPrepareMessage || '字幕生成已中断，请重试')
            : isX() && /扫描副本.*X 视频音频|没有可复制的音频源/.test(error.message)
                ? '暂时无法生成 AI 字幕，可尝试打开帖子或刷新页面后重试'
                : /decode|解码|audio data/i.test(error.message)
                    ? '当前视频音频格式暂不支持，请重试或使用桌面版 Chrome/Edge'
                    : error.message;
        console.warn(isHtml() ? '[FluentRead] 本地媒体 AI 字幕请求失败' : '[FluentRead] X AI 完整字幕请求失败', error);
        onChange();
    };

    const ensureToolkit = (): Promise<VideoAiCaptureToolkit> => {
        if (toolkit) return Promise.resolve(toolkit);
        if (!toolkitPromise) {
            toolkitPromise = loadToolkit().then(({createVideoAiCaptureToolkit}) => {
                if (dead()) throw new Error('AI 字幕运行时已销毁');
                toolkit = createVideoAiCaptureToolkit({
                    pcmWorkletUrl: worklet(),
                    send,
                    getRequestIdentity: sessionId => aiRequests.read(sessionId),
                    messageTarget: msgTarget(),
                    resolveXDescriptor: isX()
                        ? (video, signal) => resolveX(video, signal, currentCacheRequest()?.source)
                        : undefined,
                    getAudio: (video, signal) => {
                        if (!isX() || video !== getVideo()) return Promise.resolve(null);
                        replay();
                        return readX(video, signal, currentCacheRequest()?.source);
                    },
                    getVideo,
                    capturePlayback: media => isHtml() && (Boolean(media.srcObject) || /^blob:/i.test(media.currentSrc || media.src)
                        || /\.m3u8(?:[?#]|$)/i.test(media.currentSrc || media.src) || !Number.isFinite(media.duration) || media.duration > 1200),
                    fallbackToPlayback: media => isX() && (Boolean(media.srcObject) || /^blob:/i.test(media.currentSrc || media.src)),
                    getModel: activeRecognitionModel,
                    isSupported: () => !dead() && isMedia(),
                    transcribe: transcribeAiAudioChunk,
                    onCuesProgress: (cues, sessionId) => {
                        if (!isCurrentAiCaptureSession(sessionId)) return;
                        publishAiSubtitleCues(cues.map(cue => ({...cue, availableAtMs: 0, translationAvailableAtMs: 0})));
                    },
                    onTranscriptionComplete: prepareFullAiCues,
                    onError: handleCaptureError,
                    onStateChange: onChange,
                    onProgress: progress => {
                        if (progress.phase !== 'idle' && (dead() || !isCurMedia())) return;
                        setAiFullProgress(progress);
                        if (progress.phase === 'ready') cancelAiTranscription(ctrl()!.getSessionId(), 'complete');
                    },
                    onSessionStart: sessionId => { if (isCurrentAiCaptureSession(sessionId)) prepareAiTranscription(sessionId); },
                    onInvalidate: (reason, sessionId) => { cancelAiTranscription(sessionId, reason); },
                });
                return toolkit;
            }).finally(() => {
                toolkitPromise = null;
            });
        }
        return toolkitPromise;
    };

    const aiSubtitleSession = new VideoAiSubtitleSession({
        readRequest: currentCacheRequest,
        canRestore: () => !dead() && canRead() && !isActive() && !hasTracks() && !hasCue() && !hasSidecar(),
        get: async request => {
            const cues = await transcriptCache.get(request);
            if (cues?.length && !dead()) await ensureToolkit();
            return cues;
        },
        set: (request, cues) => transcriptCache.set(request, cues),
        restore: cues => {
            resetAiSubtitleCues();
            aiCaptureError = '';
            guard.bindAiSession(getVideo());
            const restored = Boolean(ctrl()?.restore(cues));
            if (!restored) clrAi();
            return restored;
        },
    });

    const startFull = (): boolean => {
        if (dead() || !isMedia()) return false;
        syncActive();
        aiSubtitleSession.beginGeneration();
        resetAiSubtitleCues();
        aiFullPhase = 'capturing';
        aiFullProgress = createIdleProgress('capturing', 'realtime-scan');
        aiCaptureError = '';
        guard.bindAiSession(getVideo());
        persist({videoTranslationEnabled: true, videoSubtitleVisible: true});
        if (toolkit) {
            const started = toolkit.controller.start();
            if (!started) { clrAi(); setIdleState(); }
            return started;
        }
        const token = ++startToken;
        pendingStart = true;
        onChange();
        void ensureToolkit().then(loaded => {
            if (token !== startToken || dead()) return;
            pendingStart = false;
            if (!isCurMedia()) {
                clrAi();
                setIdleState();
                return;
            }
            if (!loaded.controller.start()) { clrAi(); setIdleState(); }
        }).catch(error => {
            if (token !== startToken || dead()) return;
            pendingStart = false;
            handleCaptureError(error instanceof Error ? error : new Error(String(error)));
        });
        return true;
    };

    const stopFull = () => {
        startToken += 1;
        pendingStart = false;
        prepareFailure = null;
        clrAi();
        aiSubtitleSession.reset();
        aiCaptureError = '';
        ctrl()?.cancel();
        resetAiSubtitleCues();
        setIdleState();
    };

    const restoreCached = () => aiSubtitleSession.restoreCached();

    const modelSetup = createVideoAiModelSetup({
        sendMessage: send,
        getConfiguredModel: normModel,
        isNative: () => getProv() === 'native-qwen',
        captureRequest: () => {
            const pk = pageKey();
            const mediaEpoch = guard.epoch;
            const language = activeVideoLanguage;
            const provider = getProv();
            const nativeBaseUrl = getBase();
            const regenerating = regenerateAiRequested;
            return () => !dead() && cfg.on && cfg.videoTranslationEnabled
                && (!isActive() || (regenerating && aiFullPhase === 'ready'))
                && pk === pageKey() && mediaEpoch === guard.epoch
                && getVideo() !== null && language === activeVideoLanguage
                && provider === getProv() && nativeBaseUrl === getBase();
        },
        persistModel: model => persist({videoLocalModel: model}),
        startGeneration: () => {
            if (isActive()) stopFull();
            regenerateAiRequested = false;
            startFull();
        },
        setError: message => { aiCaptureError = message; },
        formatDownloadError: message => formatVideoAiModelDownloadError(message, getVideoUiLanguage(cfg.uiLanguage)),
        watchDownload,
        onChange: () => { if (!dead()) onUi(); },
    });

    const modelMenu = createVideoAiModelMenu({
        setup: modelSetup,
        isCurrent: () => !dead() && canRead(),
        mediaEpoch: () => guard.epoch,
        restoreCache: restoreCached,
        invalidateCache: () => aiSubtitleSession.invalidate(),
        setRegenerating: regenerate => { regenerateAiRequested = regenerate; },
        ensureEnabled: () => persist({videoTranslationEnabled: true, videoSubtitleVisible: true}),
        supportsLocal: localAi ?? (() => browserCapabilities.extensionDom),
        setError: message => { aiCaptureError = message; },
        canSelect: () => !isActive() || aiFullPhase === 'ready',
    });

    return {
        modelSetup,
        modelMenu,
        act: isActive,
        ph: () => aiFullPhase,
        prog: () => aiFullProgress,
        cues: () => aiCues,
        lang: () => activeVideoLanguage,
        menu: () => ({
            fullActive: isActive(),
            phase: aiFullPhase,
            progress: aiFullProgress,
            error: aiCaptureError,
            cuesLength: aiCues.length,
            provider: activeAiProvider,
            model: activeAiModel,
            isRestored: aiSubtitleSession.isRestored,
            isRestoring: aiSubtitleSession.isRestoring,
            finishPlaybackCapture: () => ctrl()?.finishPlaybackCapture() ?? false,
        }),
        start: startFull,
        stop: stopFull,
        restore: restoreCached,
        inv: () => aiSubtitleSession.invalidate(),
        updId: () => aiSubtitleSession.updateMediaIdentity(),
        persist: () => {
            if (aiFullPhase === 'ready' && aiFullProgress.captureMode !== 'playback') aiSubtitleSession.persistCompleted(aiCues);
        },
        clear: () => {
            modelSetup.reset();
            regenerateAiRequested = false;
            aiCues = [];
        },
        onCfg: (nextConfig, languageChanged, mediaPage) => {
            const nextAiModel = normModel(nextConfig);
            const providerChanged = nextConfig.videoTranscriptionProvider !== activeAiProvider
                || nextConfig.videoNativeAsrBaseUrl !== activeNativeBaseUrl;
            if (nextAiModel === activeAiModel && !languageChanged && !providerChanged) return;
            if (languageChanged || providerChanged) modelSetup.reset();
            aiSubtitleSession.invalidate();
            activeVideoLanguage = nextConfig.videoSourceLanguage;
            const captureWasActive = isActive();
            syncActive(nextConfig);
            if (captureWasActive) {
                stopFull();
                aiCues = [];
                resetTrack();
                aiCaptureError = '识别设置已更改，请重新请求 AI 字幕';
            }
            if (languageChanged && mediaPage) replay();
        },
        onOff: () => {
            modelSetup.reset();
            if (isActive()) stopFull();
        },
        destroy: () => {
            startToken += 1;
            pendingStart = false;
            prepareFailure = null;
            modelSetup.reset();
            aiSubtitleSession.dispose();
            transcriptCache.dispose();
            aiRequests.dispose();
            ctrl()?.destroy();
            toolkit = null;
        },
    };
}
