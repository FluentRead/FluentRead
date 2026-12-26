/**
 * @file src/features/video-subtitle/content/runtime.ts
 * 文件职责：装配 HTML 音视频、站点视频及会议字幕运行时，并协调 YouTube/X 原生字幕、FluentRead 原文与双语显示层、目标语言人工轨、逐条翻译、校时、菜单、非 X 站点的完整句学习与下载；挂载后接收 YouTube 桥回放的早到时间轴；菜单关闭字幕时保留播放器入口，设置中心关闭功能时移除入口；独立管理 YouTube 播放器的原生字幕隐藏所有权，切句不释放，离开或关闭功能时恢复。
 * 主要内容：挂载原句学习与共享读音会话的独立本地读音控制器，预取后续句读音，原文变化立即作废旧读音，字幕隐藏或关闭取消请求；读音开关复用既有配置与菜单并保持仅译文模式语义，说明与下载可独立展开，Escape 逐层关闭且菜单关闭重置临时展开状态；双语顺序复用现有外观配置即时保存与重排，不重发翻译；X 信息流跨视频切换保留同站公开媒体 LRU 候选并在原生字幕匹配中计入已识别缩略图与媒体 ID，快速音轨缺失时允许 MSE 媒体安全回退到只读播放采集，AI 字幕发布后立即触发预翻译；翻译失败与限流冷却状态通过菜单与入口状态指示提供一键重试，原始轨拉取采用有界指数退避，seek 抢占取消过期在途预取，后台不可见时暂停 1Hz 轮询并在缺失 rVFC 时平滑回退 rAF；跨浏览器统一标准/WebKit 全屏与画中画原生轨同步。
 * 模块边界：本文件只在 content 页面编排，同视频底控的局部显隐订阅与字幕布局共用帧调度，帧内只校准已展开的菜单；关闭时保留入口状态，打开时一次同步内容、宿主和焦点；完整 AI 字幕缓存请求与提交身份由 subtitleSession 拥有，requestSession 将完整采集映射为后台单流的唯一请求代际；采集资源仍归 fullCapture，不拦截 fetch/XHR 也不实现翻译 provider，翻译经统一 service client。
 */
import {createHtmlMediaHost, mountWhenHtmlMediaPresent} from './htmlMedia';
import {createApp, h, shallowReactive} from 'vue';
import {createUiI18nPlugin} from '@/src/ui/i18n';
import {NATIVE_QWEN_ASR_MODEL} from '@/src/core/messaging/video';
import {isElementInPictureInPicture, onFullscreenChange} from '@/src/platform/dom/fullscreen';
import {createNativeFullscreenSubtitles} from './nativeFullscreen';
import {computeSeekKeepSources, createVideoCaptionClock} from './captionClock';
import {createCaptionFetchBackoff} from './retryBackoff';
import {createSavedVideoPositionRestorer, createVideoStudyEnhancements, getVideoLearningSource, type MutableVideoSentenceLearningProps} from './sentenceLearningHost';
import {createVideoSentenceLearningSession} from './sentenceLearningSession';
import {createVideoLearningPlacementOwner} from './sentenceLearningPlacement';
import sentenceLearningStyles from '../ui/videoSentenceLearning.css?inline';
import {hasDistinctTranslation} from '@/src/core/translation/result';
import browser from 'webextension-polyfill';
import {sendVideoSubtitleRequest} from './backgroundClient';
import {sendRuntimeMessage} from '@/src/platform/browser/runtimeMessages';
import {
  VIDEO_AI_CAPTION_CONTAINER_ID,
  VIDEO_CAPTION_CONTAINER_SELECTOR,
  VIDEO_SUBTITLE_PANEL_ID,
  VIDEO_SUBTITLE_PANEL_ACTIVE_CLASS,
  VIDEO_TRANSLATION_BUTTON_ID,
  VIDEO_TRANSLATION_MENU_ID,
  VIDEO_DISPLAY_TRANSLATION_ONLY_CLASS,
  VIDEO_DISPLAY_ORIGINAL_ONLY_CLASS,
  VIDEO_DISPLAY_HIDDEN_CLASS,
  VIDEO_NORMALIZED_CAPTION_CLASS,
  VIDEO_CAPTION_STABILITY_MS,
  VIDEO_CAPTION_MAX_WAIT_MS,
  normalizeVideoSubtitleDisplayMode,
  getTimedTextCacheKey,
  isOriginalTimedTextUrl,
  downloadSubtitleSrt,
  isYouTubeVideoPage,
  isXVideoPage,
  isXHostPage,
  isSupportedVideoPage,
  isHtmlMediaPage,
  readVisibleCaptionText,
  findCaptionContainer,
  findVideoPlayer,
  getVideoPageKey,
  markVideoUi,
  videoUi,
  getOrCreateTranslationOverlay,
  removeTranslationOverlay, clearRenderedVideoTranslation, deactivateNormalizedVideoCaption, readVideoPlaybackTimeMs,
  syncTranslationOverlayPosition,
  applyVideoDisplayState,
  installVideoSubtitleStyle,
  getVideoUiLanguage,
  localizeVideoUiText,
  writeVideoCaptionText,
  createVideoSubtitleKaraoke,
} from './ui';
import {XCaptionSource} from './xCaptionSource';
import {XHlsAudioReader} from './hlsAudioRuntime';
import {XSubtitleLoader} from './xSubtitleLoader';
import {VideoTranslationCache} from './translationCache';
import {createVideoReadingPlayer} from './readingAnnotationPlayer';
import {VideoPretranslationController} from './pretranslationController';
import {buildAsrTranslationTrack} from './sentenceTimeline';
import {getVideoTranslationConfigFingerprint, normalizeVideoCaptionText, revealVideoSubtitleTranslation, selectYoutubeCaptionCue, selectVideoSubtitleCueAtOffset, findProgressiveVideoCaptionCue, findActiveVideoCaptionCue, selectProgressiveVideoCaptionCue, type YoutubeCueSelection} from './subtitleLogic';
import { config, requestConfigPatch, subscribeConfig } from '@/src/services/config/store';
import {type Config, normalizeVideoSubtitleOffsetMs} from '@/src/core/config/model';
import { translateVideoText, translateVideoTextBatch } from '@/src/services/translation/client';
import {subscribeVideoReadingMemoryChanges, translateVideoSubtitleWithMemory, translateVideoSubtitlesBatchWithMemory} from './readingMemory';
import {
  buildYoutubeTimedTextUrl,
  chooseYoutubeCaptionTrackForLocation,
  finalizeVideoSubtitleCues,
  parseYoutubeTimedTextResponse,
  type VideoSubtitleCue,
} from './youtubeSubtitleData';
import {validateYoutubeTimedTextMessage} from './youtubeTimedTextMessage';
import {YOUTUBE_BRIDGE_REPLAY_EVENT} from './youtubeTimedTextBridgeCore';
import {getVideoPretranslationWindowMs} from './serviceProfile';
import {
  isSameXVideoPage,
  isSubtitleManifestOrSidecarUrl,
  parseHlsSubtitleManifest,
  parseXVideoBridgeMessage,
  selectXSubtitleLanguageResources,
  X_VIDEO_MEDIA_RESOURCES_MESSAGE,
} from './xVideoSubtitleData';
import {querySelectorAllDeep} from '@/src/shared/dom/shadowQuery';
import {normalizeVideoLocalTranscriptionModel, normalizeVideoAiRecognitionMetadata} from '@/src/features/video-subtitle/transcription';
import {finalizeVideoAiCuesForPlayback} from './video-ai/cueTimeline';
import {
  VideoAiFullCaptureController,
  type VideoAiAudioChunk,
  type VideoAiTranscriptionResult,
  type VideoAiFullCapturePhase,
  type VideoAiFullCaptureProgress,
} from './video-ai/fullCapture';
import { encodeVideoAiPcm16Base64, VIDEO_AI_SAMPLE_RATE } from './video-ai/audioWindow';
import type { VideoAiStabilizedCue } from './video-ai/streamingTranscript';
import {browserCapabilities} from '@/src/platform/browser/capabilities';
import {formatVideoAiModelDownloadError, setVideoMenuDownloadStatus, syncVideoPlayerMenuLayout} from './playerMenu';
import {createVideoRuntimeMenuControls, type VideoRuntimeMenuControls} from './runtimeMenuControls';
import {createVideoAiModelSetup} from './video-ai/modelSetup';
import {VideoAiSubtitleSession} from './video-ai/subtitleSession';
import {VideoAiRequestSession} from './video-ai/requestSession';
import {createVideoAiModelMenu} from './video-ai/modelMenu';
import {videoModelDownloadId} from '@/src/core/download/progress';
import {watchContentDownloadProgress} from '@/src/platform/storage/downloadProgress';
import {isVideoSubtitleInTargetLanguage} from './subtitleLanguage';
import {createVideoPlayerLocator} from './videoPlayerLocator';
import {createVideoPlayerBinding, type VideoPlayerBinding} from './videoPlayerBinding';
import {getVideoTranscriptionCacheRequest, getVideoTranscriptionMediaTransition, VideoMediaSwitchGuard, VideoTranscriptionCacheClient} from './transcriptionCacheClient';
import type {VideoAiSubtitleCacheSource} from '../transcriptionCache';
import {getCaptionPlatform} from './platforms';
import {getBilibiliPart, getCourseCaptionRequest} from './courseCaptionData';
import {mountPlatformCaptions} from './platformRuntime';
import {createYoutubeNativeCaptionVisibility} from './youtubeNativeCaptionVisibility';
import {BilibiliAiSource} from './bilibiliAiSource';
import {readBilibiliAudio} from './bilibiliAudio';
import {requestBilibiliCaptionManifest} from './bilibiliCaptionBridge';
import {YoutubeHumanCaptions} from './youtubeHumanCaptions';
import {readVideoCaptionText} from './subtitleTransport';
import {TimedTextTrackCache} from './timedTextTrackCache';
import {createVideoSubtitleDownloads} from './downloads';
import {confirmVideoSubtitleExport} from './exportPrompt';
import {createSubtitleLayoutObserver} from './subtitleLayoutObserver';
import {clearVideoSubtitleModeNotice} from './modeShortcut';
import {registerActiveVideoSubtitleModeController} from './activeModeController';

type VideoConfigPatch = Partial<Pick<Config, 'videoTranslationEnabled' | 'videoSubtitleVisible' | 'videoSubtitleDisplayMode' | 'videoSubtitleFontSize' | 'videoSubtitleOffsetMs' | 'videoLocalModel' | 'videoSubtitleAppearance'>>;

/**
 * 挂载 YouTube / X 与 HTML 音视频的字幕入口；普通媒体按需启停并使用独立浮层。
 * X 的 AI 字幕是用户主动点击后，先完整采集视频音频，再交给扩展 offscreen
 * 页面内的本地 Whisper 模型和翻译服务；默认不会采集音频，音频不会离开浏览器。
 */
export function mountVideoSubtitleTranslation(): () => void {
  if (!isHtmlMediaPage()) return mountVideoSubtitleRuntime();
  let dispose: (() => void) | undefined;
  const sync = () => {
    if (config.on && config.videoTranslationEnabled) dispose ??= mountWhenHtmlMediaPresent(mountVideoSubtitleRuntime);
    else {const previous = dispose; dispose = undefined; previous?.();}
  };
  const unsubscribe = subscribeConfig(sync);
  sync();
  return () => {unsubscribe(); const previous = dispose; dispose = undefined; previous?.();};
}

/** HTML 媒体和 X 共用原生 TextTrack / 本地识别来源；桥接请求仍限定原站点。 */
const isMediaSubtitlePage = () => isXVideoPage() || isHtmlMediaPage();

function mountVideoSubtitleRuntime(): () => void {
  const platform = getCaptionPlatform(window.location);
  // Coursera 只在播放器已发布可读取的完整轨时使用课程入口，其余播放器沿用 HTML 媒体路径。
  const courseraHasTrack = import.meta.env.BROWSER !== 'userscript' && platform === 'coursera'
    && querySelectorAllDeep(document, 'video').some(video => getCourseCaptionRequest('coursera', new URL(window.location.href), video as HTMLVideoElement));
  if (platform && (platform !== 'coursera' || courseraHasTrack)) return mountPlatformCaptions({
    document, window, config, subscribe: subscribeConfig,
    createBilibiliAi: platform === 'bilibili' && browserCapabilities.extensionDom
      && window.location.protocol === 'https:' && typeof OfflineAudioContext === 'function'
      ? (getVideo, changed) => {
        let resolvedPart = '';
        let resolvedCid = 0;
        const resolveBilibiliCid = async (part: string, signal: AbortSignal): Promise<number> => {
          if (part && part === resolvedPart && resolvedCid > 0) return resolvedCid;
          const cid = await requestBilibiliCaptionManifest(window, part, signal);
          if (part && Number.isSafeInteger(cid) && cid > 0) {
            resolvedPart = part;
            resolvedCid = cid;
          }
          return cid;
        };
        return new BilibiliAiSource({
          send: sendRuntimeMessage, getVideo, changed,
          getCid: resolveBilibiliCid,
          getModel: () => config.videoLocalModel,
          getLanguage: () => config.videoSourceLanguage,
          getProvider: () => config.videoTranscriptionProvider,
          getNativeBaseUrl: () => config.videoNativeAsrBaseUrl,
          getAudio: (video, signal) => readBilibiliAudio(getBilibiliPart(new URL(window.location.href)), video, signal, {
            fetch: (input, init) => fetch(input, init),
            manifest: resolveBilibiliCid,
            decode: audio => new OfflineAudioContext(1, 1, VIDEO_AI_SAMPLE_RATE).decodeAudioData(audio),
          }),
        });
      } : undefined,
    translate: translateVideoText,
    patch: patch => { void requestConfigPatch(patch, sendRuntimeMessage).catch(() => undefined); },
    label: text => localizeVideoUiText(text, getVideoUiLanguage(config.uiLanguage)),
    download: downloadSubtitleSrt,
    iconUrl: browser.runtime.getURL('icon/128.png'),
    openSettings: () => { void sendRuntimeMessage({type: 'openOptionsPage', section: 'settings-video'}).catch(() => undefined); },
  });
  // X 是 SPA：内容脚本可能先在 /home 加载，之后才无刷新进入 /status。
  // 在 X 域常驻控制器，信息流、个人主页和帖子共用当前视频定位。
  if (!isSupportedVideoPage() && !isXHostPage()) return () => undefined;

  const style = installVideoSubtitleStyle();
  if (!isXVideoPage()) style.textContent += sentenceLearningStyles;
  let destroyed = false;
  let generation = 0;
  let lastSource = '';
  let lastTranslatedSource = '';
  let lastTranslatedText = '';
  let humanCaptionKey = '';
  let videoPageKey = getVideoPageKey();
  let uiSyncTimer: number | undefined;
  let captionObserver: MutationObserver | undefined;
  let observedContainer: HTMLElement | null = null;
  const nativeCaptionVisibility = createYoutubeNativeCaptionVisibility();
  let menuControls!: VideoRuntimeMenuControls;
  let pendingTranslationSource = '';
  let pendingTranslationOverlay: HTMLElement | null = null;
  let translationLoopRunning = false;
  let stableCaptionTimer: ReturnType<typeof setTimeout> | undefined;
  let stableCaptionSource = '';
  let stableCaptionOverlay: HTMLElement | null = null;
  let stableCaptionStartedAt: number | undefined;
  let subtitleOffsetMs = normalizeVideoSubtitleOffsetMs(config.videoSubtitleOffsetMs);
  const capturedSubtitleTracks = new TimedTextTrackCache(() => pretranslationTrackKey);
  const humanCaptions = new YoutubeHumanCaptions((input, init) => fetch(input, init), () => { if (!destroyed) { resetTranslationState(); scheduleUpdate(); nativeFullscreen.sync(); } });
  const videoMemoryPorts = () => ({getHref: () => window.location.href, getSourceLanguageFallback: () => config.from, getTargetLanguage: () => config.to, getCues: () => asrTrack?.context ?? pretranslationCues, translate: translateVideoText, translateBatch: translateVideoTextBatch, config});
  const translateSubtitleWithMemory = (text: string, signal?: AbortSignal, sourceLang?: string, prefetch?: boolean): Promise<string> => translateVideoSubtitleWithMemory(text, signal, sourceLang, videoMemoryPorts(), prefetch === undefined ? undefined : {prefetch});
  const translateSubtitlesBatchWithMemory = (texts: string[], signal?: AbortSignal, sourceLang?: string, prefetch?: boolean): Promise<string[]> => translateVideoSubtitlesBatchWithMemory(texts, signal, sourceLang, videoMemoryPorts(), prefetch === undefined ? undefined : {prefetch});
  const videoTranslator = new VideoTranslationCache(
    (text, signal, prefetch) => translateSubtitleWithMemory(text, signal, isMediaSubtitlePage() ? config.videoSourceLanguage : undefined, prefetch),
    {translateBatch: (texts, signal, prefetch) => translateSubtitlesBatchWithMemory(texts, signal, isMediaSubtitlePage() ? config.videoSourceLanguage : undefined, prefetch)},
  );
  const unsubscribePersonalCorrections = subscribeVideoReadingMemoryChanges(() => { if (!destroyed) { videoTranslator.clear(); resetTranslationState(); scheduleUpdate(); nativeFullscreen.sync(); } });
  let observedVideo: HTMLMediaElement | null = null;
  const learningPlacement = createVideoLearningPlacementOwner(() => config.videoSentenceLearningAppearance, subscribeConfig);
  const restorePosition = createSavedVideoPositionRestorer(), restoreSavedVideoPosition = () => { if (isMediaSubtitlePage() && observedVideo) restorePosition.restore(observedVideo, window.location, document); };
  const {activeStudy, dispose: disposeStudyEnhancements} = createVideoStudyEnhancements({
    isDestroyed: () => destroyed, getVideo: () => observedVideo, isEnabled: () => !destroyed && config.on && config.videoTranslationEnabled && canReadVideo(),
    getSubtitleOffsetMs: () => subtitleOffsetMs, getCurrentTimeMs: () => getCurrentVideoTimeMs(), getCues: () => pretranslationCues,
    setSubtitleOffsetMs: (nextOffset) => { subtitleOffsetMs = nextOffset; resetTranslationState(); schedulePretranslation(); persistVideoConfig({videoSubtitleOffsetMs: nextOffset}); },
    getTranslation: (text) => videoTranslator.peek(text) ?? lastTranslatedText, getLanguages: () => ({sourceLanguage: reading.sourceContext.getLanguage() || config.from, targetLanguage: config.to}),
    onBlindModeVisibilityChange: (hidden) => { if (hidden) resetTranslationState(); else scheduleUpdate(); }, onLoadDroppedSubtitles: (fileName, cues) => { const entry = {url: `dropped:${fileName}`, cues}; capturedSubtitleTracks.set('dropped:subtitle', entry); if (isMediaSubtitlePage()) xSubtitleCues = cues; setPretranslationTrack('dropped:subtitle', entry); scheduleUpdate(); updatePlayerUiState(); },
  });
  const reading = createVideoReadingPlayer({
    getPlayer: () => playerLocator.getTarget()?.player || (isYouTubeVideoPage() ? findVideoPlayer() : null), canRead: () => canReadVideo(),
    getSourceContext: () => ({key: pretranslationTrackKey, captured: capturedSubtitleTracks.get(pretranslationTrackKey), cues: pretranslationCues}),
    nativeSync: () => nativeFullscreen.sync(), scheduleLayout: () => scheduleSubtitleLayout(), updateMenu: () => updatePlayerUiState(),
    updateCaption: () => { lastSource = ''; scheduleUpdate(); }, resetCaption: (preserveReading) => resetTranslationState(false, preserveReading),
  });
  const learning = createVideoSentenceLearningSession({markUi: markVideoUi, place: learningPlacement.place,
    load: async () => (await import('../ui/VideoSentenceLearning.vue')).default,
    mount: (view, host, props) => {const app = createApp({render: () => h(view, props)}); app.use(createUiI18nPlugin({uiRoot: null})); try {app.mount(host);} catch (error) {app.unmount(); throw error;} return () => app.unmount();},
    readTarget: () => {const target = playerLocator.getTarget(); return target?.video === observedVideo ? target : null;},
    canOpen: () => !destroyed && !isXVideoPage() && canReadVideo() && (!isAiFullActive() || aiFullPhase === 'ready' || aiFullProgress.captureMode === 'playback'),
    readProps: ({video}, onClose) => shallowReactive<MutableVideoSentenceLearningProps>({...getVideoLearningSource(video, window.location, document), video, cues: reading.sourceContext.getCues(),
      sourceLanguage: reading.sourceContext.getLanguage() || config.from, targetLanguage: config.to, onClose, readingSession: reading.session,
      translate: (text, signal) => translateSubtitleWithMemory(text, signal, reading.sourceContext.getLanguage() || undefined),
    }),
  });
  const closeSentenceLearning = learning.close;
  const openSentenceLearning = learning.open;
  const subtitleLayout = createSubtitleLayoutObserver(() => {
    const target = playerLocator.getTarget();
    if (learning.isOpen() && target?.video === observedVideo) learning.syncPlayer(target.player, target.video);
    const activeMenu = menuControls?.getMenuElement();
    if (activeMenu?.isConnected && !activeMenu.hidden) {
      playerBinding?.syncMenuHost();
      syncVideoPlayerMenuLayout(activeMenu);
    }
    syncTranslationOverlayPosition(observedContainer);
  }, isYouTubeVideoPage);
  const scheduleSubtitleLayout = subtitleLayout.schedule;
  const observeSubtitleLayout = subtitleLayout.observe;
  let pretranslationTrackRequest: Promise<void> | undefined;
  let pretranslationTrackAbort: AbortController | undefined;
  let pretranslationTrackRequestKey = '';
  let preAsrManifestKey = '';
  let preAsrManifestAbort: AbortController | undefined;
  const pretranslationTrackBackoff = createCaptionFetchBackoff();
  const coarsePointerQuery = typeof window.matchMedia === 'function' ? window.matchMedia('(pointer: coarse)') : null;
  let pretranslationTrackKey = '';
  let pretranslationCues: VideoSubtitleCue[] = [];
  let asrTrack: ReturnType<typeof buildAsrTranslationTrack> | undefined;
  const translationCues = () => asrTrack?.phrases ?? pretranslationCues;
  const translationCue = (cue: VideoSubtitleCue | null) => cue && (asrTrack?.byCue.get(cue) ?? cue);
  let pretranslationCacheVersion = 0;
  let pretranslationConfigKey = getVideoTranslationConfigFingerprint(config);
  let progressiveCueKey = '';
  let progressiveCue: VideoSubtitleCue | null = null;
  let progressiveTranslation = '';
  let normalizedCaptionActive = false;
  let aiFullCapture: VideoAiFullCaptureController | null = null;
  let aiFullPhase: VideoAiFullCapturePhase = 'idle';
  const createAiFullProgress = (phase: VideoAiFullCapturePhase = 'idle', captureMode?: VideoAiFullCaptureProgress['captureMode']): VideoAiFullCaptureProgress => ({
    phase, captureMode, progress: 0, capturedMs: 0, durationMs: 0, transcribedMs: 0, windowIndex: 0, windowCount: 0,
  });
  let aiFullProgress: VideoAiFullCaptureProgress = createAiFullProgress();
  // 模型缺失和采集错误都在播放器菜单中以同一份状态展示。
  let aiCaptureError = '';
  let aiCues: VideoSubtitleCue[] = [];
  let regenerateAiRequested = false;
  let activeAiModel = normalizeVideoLocalTranscriptionModel(config.videoLocalModel);
  let activeAiProvider = config.videoTranscriptionProvider;
  let activeNativeBaseUrl = config.videoNativeAsrBaseUrl;
  const activeRecognitionModel = () => activeAiProvider === 'native-qwen' ? NATIVE_QWEN_ASR_MODEL : activeAiModel;
  const aiStreamId = typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `video-ai-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const aiRequests = new VideoAiRequestSession(aiStreamId);
  let observedMediaSource = '';
  let observedStableMediaKey = '';
  let observedMediaIdentity: VideoAiSubtitleCacheSource | null = null;
  // 下载/缓存等待使用真实换媒体的代际；poster 与媒体 ID 的补全只更新缓存
  // 身份，不能让用户刚完成的模型下载失去启动识别的资格。
  const mediaGuard = new VideoMediaSwitchGuard();
  const replayXVideoBridge = () => mediaGuard.runBridgeReplay(() => document.dispatchEvent(new CustomEvent(YOUTUBE_BRIDGE_REPLAY_EVENT)));
  const isCurrentAiCaptureSession = (sessionId: number) =>
    !destroyed && mediaGuard.isCurrentAiMedia(observedVideo) && aiFullCapture?.isRequested() === true && aiFullCapture.getSessionId() === sessionId;
  let mediaMissingTimer: ReturnType<typeof setTimeout> | undefined;
  let xNativeCaptionSyncTimer: ReturnType<typeof setTimeout> | undefined;
  let activeVideoLanguage = config.videoSourceLanguage;
  const htmlMediaHost = isHtmlMediaPage() ? createHtmlMediaHost(scheduleSubtitleLayout) : null;
  const playerLocator = createVideoPlayerLocator(htmlMediaHost ? {includeAudio: true, getPlayer: htmlMediaHost.getPlayer} : {});
  let playerBinding: VideoPlayerBinding | undefined;
  let subtitlesPreviouslyVisible = config.on && config.videoTranslationEnabled && config.videoSubtitleVisible !== false;
  const transcriptCache = new VideoTranscriptionCacheClient(sendRuntimeMessage);
  const currentCacheRequest = () => {
    const request = getVideoTranscriptionCacheRequest(observedVideo, activeRecognitionModel(), activeVideoLanguage, window.location.href, observedMediaIdentity);
    return request ? {...request, provider: activeAiProvider,
      ...(activeAiProvider === 'native-qwen' ? {nativeBaseUrl: activeNativeBaseUrl} : {})} : null;
  };
  const aiSubtitleSession = new VideoAiSubtitleSession({
    readRequest: currentCacheRequest,
    canRestore: () => !destroyed && canReadVideo() && !isAiFullActive() && !xCaptionSource.hasNativeTracks() && !xCaptionSource.readNativeTrack() && xSubtitleCues.length === 0,
    get: request => transcriptCache.get(request), set: (request, cues) => transcriptCache.set(request, cues),
    restore: cues => {
      resetAiSubtitleCues(); aiCaptureError = ''; mediaGuard.bindAiSession(observedVideo);
      const restored = aiFullCapture!.restore(cues);
      if (!restored) mediaGuard.clearAiSession();
      return restored;
    },
  });
  const hlsAudio = new XHlsAudioReader();
  const xSubtitleLoader = new XSubtitleLoader({
    fetch: (url, options) => fetch(url, {...options, credentials: 'omit'}),
    language: () => config.videoSourceLanguage,
    onCues: (url, cues) => appendXSubtitleCues(url, cues),
  });
  const xSubtitleTrackKey = 'x:captions';
  let xSubtitleCues: VideoSubtitleCue[] = [];

  const isAiFullActive = () => aiFullCapture?.isActive() === true;

  const xCaptionSource = new XCaptionSource(() => ({
    video: observedVideo, player: playerLocator.getTarget()?.player, aiActive: isAiFullActive(), aiCues,
    enabled: config.on && config.videoTranslationEnabled && config.videoSubtitleVisible !== false,
    sidecarCues: pretranslationTrackKey.startsWith('x:') ? pretranslationCues : [], language: config.videoSourceLanguage,
  }));
  const syncXVideoCaptionSource = () => xCaptionSource.sync();

  const deactivateNormalizedCaption = () => { deactivateNormalizedVideoCaption(document); normalizedCaptionActive = false; };

  const clearProgressiveCaption = () => {
    progressiveCueKey = ''; progressiveCue = null; progressiveTranslation = '';
    deactivateNormalizedCaption();
  };

  const cancelStableCaption = () => {
    if (stableCaptionTimer) clearTimeout(stableCaptionTimer);
    stableCaptionTimer = undefined; stableCaptionSource = ''; stableCaptionOverlay = null; stableCaptionStartedAt = undefined;
  };

  const resetTranslationState = (preserveCaptionWait = false, preserveReading = false) => {
    if (!preserveCaptionWait) cancelStableCaption();
    generation += 1;
    if (!preserveReading) reading.clear();
    lastSource = ''; lastTranslatedSource = ''; lastTranslatedText = ''; humanCaptionKey = '';
    pendingTranslationSource = ''; pendingTranslationOverlay = null;
    clearProgressiveCaption();
    clearRenderedVideoTranslation(document, preserveReading);
    document.getElementById(VIDEO_SUBTITLE_PANEL_ID)?.classList.remove(VIDEO_SUBTITLE_PANEL_ACTIVE_CLASS);
  };

  // 译文与原文相同（包括已是目标语言而跳过翻译）时，双语只保留原文一行；仅译文模式隐藏了
  // 原文行，仍需用原文回退显示。结果按原样缓存，每次渲染时按当前显示模式决定，切换模式后立即生效。
  const visibleTranslation = (translation: string, source: string): string =>
    hasDistinctTranslation(normalizeVideoCaptionText(source), normalizeVideoCaptionText(translation)) ? translation
      : normalizeVideoSubtitleDisplayMode(config.videoSubtitleDisplayMode) === 'translation-only' ? source : '';

  // X 的双语面板以一整对字幕为更新单位。未预取到译文时先收起两行，
  // 返回后一起显示；明确失败时保留原文，让菜单中的重试仍然可用。
  const renderSynchronizedXCaption = (container: HTMLElement, source: string, translation?: string) => {
    const player = playerLocator.getTarget()?.player;
    if (!player) return;
    const result = translation || (isVideoSubtitleInTargetLanguage(source, config.to) ? source : '');
    normalizedCaptionActive = true;
    reading.renderCaption(player, container, result || videoTranslator.hasFailure(source) ? source : '', visibleTranslation(result, source));
  };

  const canReadVideo = () => config.on && config.videoTranslationEnabled && config.videoSubtitleVisible !== false;

  const canTranslateVideo = () => canReadVideo() && normalizeVideoSubtitleDisplayMode(config.videoSubtitleDisplayMode) !== 'original-only';

  // 接管状态属于播放器会话，而非某一条 cue 或可被 YouTube 整块替换的字幕容器。
  // 各显示模式都由 FluentRead 自有层呈现；关闭视频字幕功能后才交还给网站。
  const syncNativeCaptionVisibility = () => {
    const nextPlayer = config.on && config.videoTranslationEnabled && isYouTubeVideoPage()
      ? playerLocator.getTarget()?.player || null : null;
    nativeCaptionVisibility.sync(nextPlayer);
  };

  const clearPretranslationState = (clearTrack = false, preserveTranslations = false) => {
    pretranslationController.clear();
    pretranslationTrackAbort?.abort();
    pretranslationTrackAbort = undefined;
    pretranslationTrackRequest = undefined;
    pretranslationCacheVersion += 1;
    if (preserveTranslations) videoTranslator.cancelPending();
    else videoTranslator.clear();
    resetTranslationState();
    if (clearTrack) {
      reading.reset();
      preAsrManifestAbort?.abort();
      preAsrManifestAbort = undefined;
      preAsrManifestKey = '';
      pretranslationTrackRequest = undefined;
      pretranslationTrackRequestKey = '';
      pretranslationTrackBackoff.reset();
      pretranslationTrackKey = '';
      pretranslationCues = [];
      asrTrack = undefined;
      activeStudy.setCues([]);
      learning.updateCues(reading.sourceContext.getCues(), reading.sourceContext.getLanguage());
    }
  };

  const getCachedVideoTranslation = (source: string, prefetch = false, cue?: VideoSubtitleCue): Promise<string> => {
    if (config.videoPreferHumanSubtitles && isYouTubeVideoPage()) {
      const currentMs = getCurrentVideoTimeMs() - subtitleOffsetMs;
      const active = cue || findProgressiveVideoCaptionCue(pretranslationCues, source, currentMs);
      const time = prefetch && active ? active.startMs + active.durationMs / 2 : currentMs;
      const human = humanCaptions.at(time);
      if (human) return Promise.resolve(human);
    }
    return videoTranslator.request(source, prefetch);
  };

  const nativeFullscreen = createNativeFullscreenSubtitles(() => {
    const mode = normalizeVideoSubtitleDisplayMode(config.videoSubtitleDisplayMode);
    return {
      video: observedVideo as HTMLVideoElement | null, enabled: canReadVideo() && isSupportedVideoPage(),
      cues: mode === 'original-only' ? pretranslationCues : translationCues(), mode, offsetMs: subtitleOffsetMs,
      language: mode === 'original-only' ? (reading.sourceContext.getLanguage() || config.from) : config.to,
      bilingualOrder: config.videoSubtitleAppearance.bilingualOrder,
      revision: `${videoTranslator.revision}:${humanCaptions.revision}:${config.to}:${config.videoPreferHumanSubtitles}`,
      translation: (source, cue) => (config.videoPreferHumanSubtitles ? humanCaptions.at(cue.startMs + cue.durationMs / 2) : '')
        || (isVideoSubtitleInTargetLanguage(source, config.to) ? source : videoTranslator.peek(source)),
      reading: {enabled: reading.enabled(), source: reading.state.source, text: reading.state.result?.text || ''},
    };
  });

  const getCurrentVideoTimeMs = () => readVideoPlaybackTimeMs(
    playerLocator.getTarget()?.player || (isYouTubeVideoPage() ? findVideoPlayer() : null), observedVideo);

  const hasAdjustedTimeline = () => subtitleOffsetMs !== 0 && pretranslationCues.length > 0;
  const getAdjustedCaptionCue = () => selectVideoSubtitleCueAtOffset(pretranslationCues, getCurrentVideoTimeMs(), subtitleOffsetMs);
  // 逐字高亮默认关闭；开启后原文与译文按当前句的时间一起扫光，手动校时同样生效。
  const karaoke = createVideoSubtitleKaraoke(() => canReadVideo() ? observedVideo : null,
    () => progressiveCue || getAdjustedCaptionCue(), () => subtitleOffsetMs);
  const readCurrentCaptionText = (container: Element | null): string => {
    if (!container) return '';
    if (!hasAdjustedTimeline()) return readVisibleCaptionText(container);
    if (isYouTubeVideoPage() && document.querySelector('.ytp-subtitles-button')?.getAttribute('aria-pressed') === 'false') return '';
    if (isXVideoPage() && !isAiFullActive() && !xCaptionSource.isNativeCaptionActive()) return '';
    return getAdjustedCaptionCue()?.text || '';
  };

  const getProgressiveCueKey = (cue: VideoSubtitleCue): string =>
    `${(cue as VideoSubtitleCue & { cueId?: string }).cueId || cue.startMs}:${normalizeVideoCaptionText(cue.text)}`;

  const findActiveProgressiveCue = () => findActiveVideoCaptionCue(pretranslationCues, getCurrentVideoTimeMs());
  const selectProgressiveCue = (source: string, selection?: YoutubeCueSelection): VideoSubtitleCue | null => {
    if (hasAdjustedTimeline()) return getAdjustedCaptionCue();
    if (isYouTubeVideoPage()) {
      // 播放时钟可能在同轮跨过句界；输入全同才复用，不保留跨帧或异步结果。
      const cues = pretranslationCues, currentMs = getCurrentVideoTimeMs();
      if (selection && selection.cues === cues && selection.source === source && selection.currentMs === currentMs) return selection.cue;
      return selectYoutubeCaptionCue(cues, source, currentMs).cue;
    }
    return selectProgressiveVideoCaptionCue(pretranslationCues, source, getCurrentVideoTimeMs());
  };

  const renderProgressiveCaption = (source: string, overlay: HTMLElement, container: HTMLElement) => {
    if (!progressiveCue) return;
    if (isMediaSubtitlePage()) {
      renderSynchronizedXCaption(container, progressiveCue.text, progressiveTranslation);
      return;
    }
    if (!progressiveTranslation) return;
    if (!visibleTranslation(progressiveTranslation, progressiveCue.text)) {
      writeVideoCaptionText(overlay, '');
      syncTranslationOverlayPosition(container);
      return;
    }

    const revealed = normalizedCaptionActive
      ? progressiveTranslation.trim()
      : revealVideoSubtitleTranslation(progressiveTranslation, source, progressiveCue.text);
    if (!revealed) return;
    writeVideoCaptionText(overlay, revealed);
    syncTranslationOverlayPosition(container);
  };

  const updateProgressiveCaption = (source: string, overlay: HTMLElement, container: HTMLElement, selection?: YoutubeCueSelection): boolean => {
    const cue = translationCue(selectProgressiveCue(source, selection));
    if (!cue) return false;

    cancelStableCaption();
    const cueKey = getProgressiveCueKey(cue);
    if (cueKey !== progressiveCueKey) {
      deactivateNormalizedCaption();
      progressiveCueKey = cueKey; progressiveCue = cue;
      progressiveTranslation = videoTranslator.peek(cue.text) || '';
      ++generation; lastTranslatedSource = ''; lastTranslatedText = '';
      if (!progressiveTranslation) writeVideoCaptionText(overlay, '');
    } else {
      progressiveCue = cue;
    }
    startCaptionClock();

    const syntheticCaptionActive = container.id === VIDEO_AI_CAPTION_CONTAINER_ID;
    const captionDiffersFromCue = normalizeVideoCaptionText(source) !== normalizeVideoCaptionText(cue.text);
    // YouTube 的整句与逐词字幕都使用同一个双语面板；避免每次换句在
    // 原生定位和归一化定位之间跳动，播放控件动画也不再分别移动两行。
    normalizedCaptionActive ||= captionDiffersFromCue || syntheticCaptionActive || isYouTubeVideoPage();
    lastSource = source;
    if (normalizedCaptionActive) {
      const player = playerLocator.getTarget()?.player || (isYouTubeVideoPage() ? findVideoPlayer() : null);
      if (player) {
        if (isMediaSubtitlePage()) renderSynchronizedXCaption(container, cue.text, progressiveTranslation);
        else reading.renderCaption(player, container, cue.text, progressiveTranslation ? visibleTranslation(progressiveTranslation, cue.text).trim() : '');
      }
    } else renderProgressiveCaption(source, overlay, container);
    if (progressiveTranslation) return true;

    const requestGeneration = generation, requestCueKey = cueKey, requestTrackVersion = pretranslationCacheVersion, requestMediaEpoch = mediaGuard.epoch, requestVideo = observedVideo;
    void getCachedVideoTranslation(cue.text, false, cue).then((translated) => {
      const result = typeof translated === 'string' ? translated.trim() : '';
      if (!result || destroyed || requestTrackVersion !== pretranslationCacheVersion || requestMediaEpoch !== mediaGuard.epoch || requestVideo !== observedVideo) return;

      if (requestGeneration !== generation || requestCueKey !== progressiveCueKey) return;
      if (observedVideo?.seeking || !canTranslateVideo()) return;
      progressiveTranslation = result;

      const currentContainer = findCaptionContainer();
      const currentSource = readCurrentCaptionText(currentContainer);
      const currentCue = translationCue(currentSource ? selectProgressiveCue(currentSource) : findActiveProgressiveCue());
      const currentCueKey = currentCue ? getProgressiveCueKey(currentCue) : '';
      if (!currentContainer || !currentSource || currentCueKey !== requestCueKey) return;
      lastSource = currentSource;
      renderProgressiveCaption(currentSource, overlay, currentContainer);
    }).catch((error) => {
      if (!destroyed && requestGeneration === generation && requestMediaEpoch === mediaGuard.epoch && requestVideo === observedVideo) {
        if (isMediaSubtitlePage()) scheduleUpdate();
        updatePlayerUiState();
        console.warn('[FluentRead] 视频字幕前置翻译失败', error);
      }
    });

    return true;
  };

  const primeUpcomingVideoCaptions = () => {
    if (destroyed || !canReadVideo() || !observedVideo || pretranslationCues.length === 0) return;
    if (isXVideoPage() && !isAiFullActive() && !xCaptionSource.isNativeCaptionActive()) return;
    const currentMs = observedVideo.currentTime * 1000 - subtitleOffsetMs;
    if (canTranslateVideo()) {
      videoTranslator.primeUpcoming(translationCues(), currentMs,
        getVideoPretranslationWindowMs(config.videoService || config.service), observedVideo.playbackRate, getCachedVideoTranslation);
    }
    if (reading.enabled()) reading.prefetchUpcoming(pretranslationCues, currentMs);
  };

  const abortStaleSeekPrefetches = () => {
    if (destroyed || !observedVideo || pretranslationCues.length === 0) return;
    const currentMs = observedVideo.currentTime * 1000 - subtitleOffsetMs;
    const windowMs = getVideoPretranslationWindowMs(config.videoService || config.service);
    videoTranslator.abortPrefetchesNotIn(computeSeekKeepSources(translationCues(), currentMs, windowMs, observedVideo.playbackRate));
  };

  const pretranslationController = new VideoPretranslationController(primeUpcomingVideoCaptions, () => {
    ensurePretranslationTrack();
    scheduleUpdate();
  });
  const schedulePretranslation = (immediate = false) => {
    if (!canReadVideo() || (!canTranslateVideo() && !reading.enabled())) { pretranslationController.clear(); return; }
    pretranslationController.schedule(immediate);
  };

  const setPretranslationTrack = (key: string, entry: { url: string; cues: VideoSubtitleCue[] }) => {
    const changed = key !== pretranslationTrackKey;
    if (changed || entry.cues !== pretranslationCues) {
      const params = isYouTubeVideoPage() && new URL(entry.url, window.location.href).searchParams;
      asrTrack = key === 'ai:capture' && activeAiProvider === 'browser' ? buildAsrTranslationTrack(entry.cues, 'whisper')
        : params && params.get('kind') === 'asr' && !params.get('tlang') ? buildAsrTranslationTrack(entry.cues) : undefined;
    }
    // 字幕时间行只在有时间轴时出现；打开的菜单需在轨道到达或清空时立即更新。
    const activeMenu = menuControls?.getMenuElement();
    if ((pretranslationCues.length > 0) !== (entry.cues.length > 0) && activeMenu && !activeMenu.hidden) {
      queueMicrotask(() => { if (!destroyed) updatePlayerUiState(); });
    }
    const replacingLoadedTrack = changed && learning.hasCues();
    if (changed) pretranslationTrackAbort?.abort();
    pretranslationTrackKey = key;
    pretranslationCues = entry.cues;
    activeStudy.setCues(entry.cues);
    if (replacingLoadedTrack) closeSentenceLearning();
    else learning.updateCues(reading.sourceContext.getCues(), reading.sourceContext.getLanguage());
    if (changed) {
      pretranslationCacheVersion += 1;
      videoTranslator.clear();
      resetTranslationState();
    }
    schedulePretranslation(changed);
  };

  const getPreferredCapturedTrack = () => {
    const active = pretranslationTrackKey ? capturedSubtitleTracks.get(pretranslationTrackKey) : undefined;
    if (active) return [pretranslationTrackKey, active] as const;
    const captured = Array.from(capturedSubtitleTracks.entries());
    const original = captured.find(([, entry]) => isOriginalTimedTextUrl(entry.url));
    return original || captured[0] || null;
  };

  const appendXSubtitleCues = (url: string, cues: VideoSubtitleCue[]) => {
    if (cues.length === 0) return;
    xSubtitleCues = finalizeVideoSubtitleCues([...xSubtitleCues, ...cues]).slice(0, 4000);
    const entry = { url, cues: xSubtitleCues };
    capturedSubtitleTracks.set(xSubtitleTrackKey, entry);
    if (canReadVideo() && !isAiFullActive()) {
      // 分片到达只补全捕获轨道；与播放器同步共用原生优先的选择入口。
      // 否则每个分片会把 x:native 切成 x:captions，随后 cuechange/定时
      // 同步又切回原生轨道，两次清空译文导致视频开头反复闪烁。
      ensurePretranslationTrack();
      scheduleUpdate();
    }
  };

  const handleXSubtitleResourceMessage = (event: MessageEvent) => {
    if (event.source !== window || event.origin !== window.location.origin || !isXVideoPage()) return;
    const isMediaMessage = (event.data as {type?: unknown} | null)?.type === X_VIDEO_MEDIA_RESOURCES_MESSAGE;
    const mediaSource = `${observedMediaSource} ${(observedVideo as HTMLVideoElement | null)?.poster || ''} ${observedMediaIdentity?.poster || ''} ${observedMediaIdentity?.mediaId || ''}`;
    const data = parseXVideoBridgeMessage(event.data, {
      matchesPage: href => isMediaMessage ? isSameXVideoPage(href, window.location.href) : getVideoPageKey(href) === videoPageKey,
      mediaSource,
      videoCount: () => document.querySelectorAll('video').length,
    });
    if (!data) return;
    if (data.kind === 'media') {
      for (const variant of data.variants) hlsAudio.rememberMedia(variant.url, variant.bitrate, variant.tweetId);
      return;
    }
    // 音轨读取器按媒体 ID 选择候选；回放旧资源不改写当前切换代际，防止新视频缺失身份时串台到旧视频音轨。
    hlsAudio.remember(data.url, data.responseText, mediaGuard.isReplaying ? 0 : undefined);
    if (data.loadCaptions && !mediaGuard.shouldBlockSidecarCaption(mediaSource, data.url, Boolean(observedVideo))) {
      xSubtitleLoader.load({ url: data.url, offsetMs: 0 }, data.responseText);
    }
  };

  const discoverHtmlHlsSubtitles = () => {
    if (destroyed || !observedVideo || !isHtmlMediaPage() || isXVideoPage()) return;
    const mediaUrl = observedVideo.currentSrc || observedVideo.src || observedVideo.querySelector<HTMLSourceElement>('source[src]')?.src || '';
    if (!mediaUrl || !isSubtitleManifestOrSidecarUrl(mediaUrl, window.location.origin) || !/\.m3u8(?:[?#]|$)/i.test(mediaUrl)) return;
    const language = config.videoSourceLanguage;
    const requestKey = `${mediaUrl}|${language}`;
    if (preAsrManifestKey === requestKey) return;
    preAsrManifestAbort?.abort();
    preAsrManifestKey = requestKey;
    const controller = new AbortController();
    preAsrManifestAbort = controller;
    const requestMediaEpoch = mediaGuard.epoch;
    const requestVideo = observedVideo;
    const credentialsFor = (targetUrl: string): RequestCredentials =>
      new URL(targetUrl).origin === window.location.origin ? 'include' : 'omit';
    void (async () => {
      try {
        const masterText = await readVideoCaptionText(mediaUrl, fetch, {
          signal: controller.signal,
          credentials: credentialsFor(mediaUrl),
          maxBytes: 1_000_000,
        });
        if (destroyed || controller.signal.aborted || requestMediaEpoch !== mediaGuard.epoch || observedVideo !== requestVideo) return;
        const master = parseHlsSubtitleManifest(masterText, mediaUrl, {pageOrigin: window.location.origin});
        if (master.cues.length > 0) {
          appendXSubtitleCues(mediaUrl, master.cues);
          return;
        }
        const languages = master.resources.filter(resource => resource.languageCode);
        const selected = languages.length > 0
          ? selectXSubtitleLanguageResources(languages, language)
          : master.resources;
        for (const rendition of selected.slice(0, 1)) {
          const text = await readVideoCaptionText(rendition.url, fetch, {
            signal: controller.signal,
            credentials: credentialsFor(rendition.url),
            maxBytes: 1_000_000,
          });
          if (destroyed || controller.signal.aborted || requestMediaEpoch !== mediaGuard.epoch || observedVideo !== requestVideo) return;
          const parsed = parseHlsSubtitleManifest(text, rendition.url, {
            segmentStartMs: rendition.offsetMs,
            pageOrigin: window.location.origin,
          });
          if (parsed.cues.length > 0) {
            appendXSubtitleCues(rendition.url, parsed.cues);
            continue;
          }
          for (const segment of parsed.resources.slice(0, 64)) {
            const segmentText = await readVideoCaptionText(segment.url, fetch, {
              signal: controller.signal,
              credentials: credentialsFor(segment.url),
              maxBytes: 1_000_000,
            });
            if (destroyed || controller.signal.aborted || requestMediaEpoch !== mediaGuard.epoch || observedVideo !== requestVideo) return;
            const segmentParsed = parseHlsSubtitleManifest(segmentText, segment.url, {
              segmentStartMs: segment.offsetMs,
              pageOrigin: window.location.origin,
            });
            if (segmentParsed.cues.length > 0) appendXSubtitleCues(segment.url, segmentParsed.cues);
          }
        }
      } catch {
        // 跨域受限、清单不含字幕轨或网络失败时静默回退到原生 TextTrack 或本地识别。
      } finally {
        if (preAsrManifestAbort === controller) preAsrManifestAbort = undefined;
      }
    })();
  };

  const ensurePretranslationTrack = () => {
    if (destroyed || !canReadVideo()) return;
    if (isYouTubeVideoPage() && canTranslateVideo()) humanCaptions.sync(document, window.location, config.to, config.videoPreferHumanSubtitles);

    // 自动恢复的缓存让位于后来到达的原生字幕；用户主动生成的 AI 时间轴保持稳定。
    const native = isMediaSubtitlePage() ? xCaptionSource.readNativeTrack() : null;
    if (aiSubtitleSession.isRestored && (native || xSubtitleCues.length > 0)) stopFullAiSubtitleGeneration();

    // AI 请求期间只允许 ai:capture 驱动翻译。X 的 sidecar 捕获会持续到达；
    // 若每秒把 track 切回 x:captions，就会反复清空 AI 翻译缓存，表现为
    // “识别有文字但译文不出现”或译文闪烁。
    if (isMediaSubtitlePage() && isAiFullActive()) {
      setPretranslationTrack('ai:capture', { url: 'ai:capture', cues: aiCues });
      return;
    }

    if (isXVideoPage() && !xCaptionSource.isNativeCaptionActive()) return;

    if (native) {
      setPretranslationTrack(`x:native:${native.languageCode}`, {url: 'x:native', cues: native.cues});
      return;
    }
    const captured = getPreferredCapturedTrack();
    if (captured) {
      setPretranslationTrack(captured[0], captured[1]);
      return;
    }

    if (isMediaSubtitlePage()) {
      discoverHtmlHlsSubtitles();
      return;
    }
    const track = chooseYoutubeCaptionTrackForLocation(document, window.location, config.from);
    if (!track) return;
    const url = buildYoutubeTimedTextUrl(track);
    const key = getTimedTextCacheKey(url);
    if (key === pretranslationTrackKey && pretranslationCues.length > 0) return;
    if (pretranslationTrackRequest) return;
    if (pretranslationTrackRequestKey === key && !pretranslationTrackBackoff.canAttempt()) return;
    if (pretranslationTrackRequestKey !== key) pretranslationTrackBackoff.reset();

    pretranslationTrackRequestKey = key;
    const requestVersion = pretranslationCacheVersion;
    const controller = new AbortController();
    pretranslationTrackAbort = controller;
    const request = (async () => {
      try {
        const text = await readVideoCaptionText(url, fetch, {credentials: 'include', signal: controller.signal});
        if (destroyed || controller.signal.aborted || requestVersion !== pretranslationCacheVersion) return;
        const cues = finalizeVideoSubtitleCues(parseYoutubeTimedTextResponse(text));
        if (cues.length === 0) {
          pretranslationTrackBackoff.recordFailure(new Error('字幕轨道返回空内容'));
          return;
        }
        const entry = { url, cues };
        capturedSubtitleTracks.set(key, entry);
        setPretranslationTrack(key, entry);
        pretranslationTrackBackoff.reset();
        scheduleUpdate();
      } catch (error) {
        // 页面尚未准备好字幕轨道时，保留 DOM 实时翻译回退，并按指数退避降低重试频率。
        if (!controller.signal.aborted && requestVersion === pretranslationCacheVersion) {
          pretranslationTrackBackoff.recordFailure(error);
        }
      } finally {
        if (pretranslationTrackAbort === controller) pretranslationTrackAbort = undefined;
      }
    })();
    pretranslationTrackRequest = request;
    void request.then(
      () => {
        if (pretranslationTrackRequest === request) pretranslationTrackRequest = undefined;
      },
      () => {
        if (pretranslationTrackRequest === request) pretranslationTrackRequest = undefined;
      },
    );
  };

  const syncVideoElement = (confirmMissing = false) => {
    const nextVideo = playerLocator.sync()?.video || null;
    if (!nextVideo && observedVideo && (observedVideo.isConnected || !confirmMissing)) {
      // 全屏切换和布局动画可能暂时隐藏仍连接的播放器；候选不可见不等于换媒体。
      if (observedVideo.isConnected) { if (mediaMissingTimer) clearTimeout(mediaMissingTimer); mediaMissingTimer = undefined; return; }
      mediaMissingTimer ??= setTimeout(() => { mediaMissingTimer = undefined; syncVideoElement(true); }, 1500);
      return;
    }
    if (mediaMissingTimer) clearTimeout(mediaMissingTimer);
    mediaMissingTimer = undefined;
    const nextSource = nextVideo?.currentSrc || nextVideo?.src || '';
    const nextIdentity = getVideoTranscriptionCacheRequest(nextVideo, activeAiModel, activeVideoLanguage, window.location.href)?.source || null;
    const previousVideo = observedVideo, previousSource = observedMediaSource, previousIdentity = observedMediaIdentity;
    const {sameMedia, identity: nextObservedIdentity, key: nextObservedKey} = getVideoTranscriptionMediaTransition(
      observedMediaIdentity, nextIdentity, Boolean(previousVideo && previousVideo === nextVideo),
      observedMediaSource, nextSource, Boolean(previousVideo?.isConnected), mediaGuard.disownedFallbackKey);
    if (nextVideo === observedVideo && nextSource === observedMediaSource && nextObservedKey === observedStableMediaKey) return;
    if (previousVideo !== nextVideo || !sameMedia) closeSentenceLearning();
    if (!sameMedia) {
      mediaGuard.noteMediaChange(previousIdentity, nextIdentity, previousSource, Boolean(previousVideo && isMediaSubtitlePage()));
      if (previousVideo) downloads.cancel();
    }
    const identityChanged = nextObservedKey !== observedStableMediaKey;
    if (sameMedia && identityChanged) mediaGuard.noteSameMediaIdentityChange();
    if (sameMedia && identityChanged && !isAiFullActive()) aiSubtitleSession.invalidate();
    xCaptionSource.restoreTracks();
    stopCaptionClock();
    pretranslationController.observe(null);
    observedVideo = nextVideo || null;
    observedMediaSource = nextSource;
    observedMediaIdentity = nextObservedIdentity;
    observedStableMediaKey = nextObservedKey;
    if (sameMedia && identityChanged) {
      aiSubtitleSession.updateMediaIdentity();
      if (aiFullPhase === 'ready' && aiFullProgress.captureMode !== 'playback') aiSubtitleSession.persistCompleted(aiCues);
    }
    if (previousVideo && isMediaSubtitlePage() && !sameMedia) {
      hlsAudio.noteMediaSwitch(previousIdentity, previousSource);
      aiModelSetup.reset(); regenerateAiRequested = false; xSubtitleLoader.reset();
      xSubtitleCues = []; aiCues = []; capturedSubtitleTracks.clear();
      stopFullAiSubtitleGeneration(); clearPretranslationState(true); removeTranslationOverlay();
      if (!observedVideo) document.getElementById(VIDEO_AI_CAPTION_CONTAINER_ID)?.remove();
      nativeFullscreen.sync();
    }
    if (!observedVideo) { activeStudy.attachMedia(null); return; }
    activeStudy.attachMedia(observedVideo, observedStableMediaKey || videoPageKey);
    restoreSavedVideoPosition();
    pretranslationController.observe(observedVideo);
    if (isMediaSubtitlePage()) replayXVideoBridge();
    startCaptionClock();
    schedulePretranslation();
    if (isMediaSubtitlePage() && (!sameMedia || identityChanged)) void restoreCachedAiSubtitles();
  };

  const transcribeAiAudioChunk = async (chunk: VideoAiAudioChunk): Promise<VideoAiTranscriptionResult> => {
    const identity = aiRequests.read(chunk.sessionId);
    if (chunk.pcm.length === 0 || !identity || !isCurrentAiCaptureSession(chunk.sessionId)) return { skipped: true };
    const response = await sendVideoSubtitleRequest(sendRuntimeMessage, {
      type: 'fluentReadTranscribeLocalVideoAudio',
      ...identity,
      audioPcm16Base64: encodeVideoAiPcm16Base64(chunk.pcm),

    });
    if (!isCurrentAiCaptureSession(chunk.sessionId)) return { skipped: true };
    if (!response?.success) {
      throw new Error(response?.error || 'AI 字幕接口没有返回文字');
    }
    return {
      provider: response.provider,
      timingSource: response.timingSource,
      text: response.text,
      segments: response.segments,
      skipped: response.skipped,
      model: response.model,
      backend: response.backend,
      gpuInfo: response.gpuInfo,
      decodeMs: response.decodeMs,
      inferenceMs: response.inferenceMs,
      audioDurationMs: response.audioDurationMs,
      threads: response.threads,
      dtype: response.dtype,
      ...normalizeVideoAiRecognitionMetadata(response),
    };
  };

  const prepareAiTranscription = (sessionId: number) => {
    const identity = aiRequests.start(sessionId, activeRecognitionModel(), activeVideoLanguage,
      {provider: activeAiProvider, nativeBaseUrl: activeNativeBaseUrl});
    if (identity) void sendVideoSubtitleRequest(sendRuntimeMessage, {type: 'fluentReadPrepareLocalVideoModel', ...identity, keepWarm: true}).catch(() => undefined);
  };
  const cancelAiTranscription = (sessionId: number, reason: string) => {
    const identity = aiRequests.read(sessionId);
    if (identity) void sendVideoSubtitleRequest(sendRuntimeMessage, {type: 'fluentReadCancelLocalVideoTranscription', ...identity, reason}).catch(() => undefined);
  };

  const setAiFullProgress = (progress: Partial<VideoAiFullCaptureProgress>) => {
    aiFullProgress = { ...aiFullProgress, ...progress };
    aiFullPhase = aiFullProgress.phase;
    updatePlayerUiState();
  };

  const resetAiSubtitleCues = () => {
    aiCues = [];
    // AI 完整生成是一轮新的字幕时间轴；旧一轮的翻译不能因为 cue 文本
    // 偶然相同而混入新视频/新模型。
    pretranslationCacheVersion += 1;
    videoTranslator.clear();
    resetTranslationState();
    setPretranslationTrack('ai:capture', { url: 'ai:capture', cues: aiCues });
  };

  const publishAiSubtitleCues = (cues: VideoSubtitleCue[]) => {
    aiCues = cues;
    learning.updateCues(cues, activeVideoLanguage);
    setPretranslationTrack('ai:capture', {url: 'ai:capture', cues: aiCues});
    aiCaptureError = '';
    syncXVideoCaptionSource();
    scheduleUpdate();
    schedulePretranslation(true);
    updatePlayerUiState();
  };

  const prepareFullAiCues = async (cues: VideoAiStabilizedCue[], sessionId: number): Promise<void> => {
    const normalizedCues = finalizeVideoAiCuesForPlayback(cues);
    if (!isCurrentAiCaptureSession(sessionId)) {
      throw new Error('本地视频完整 AI 字幕已取消');
    }
    if (aiFullProgress.captureMode !== 'playback') aiSubtitleSession.persistCompleted(normalizedCues);
    // 识别就绪或缓存命中立即恢复时间轴；翻译按播放位置预取，失败保留原文。
    publishAiSubtitleCues(normalizedCues);
  };

  aiFullCapture = new VideoAiFullCaptureController({
    pcmWorkletUrl: browser.runtime.getURL('/videoPcmWorklet.js'),
    getAudio: (video, signal) => {
      // 重放旧清单，并补查 Resource Timing 中未经过页面 Fetch/XHR 的清单。
      if (!isXVideoPage() || video !== observedVideo) return Promise.resolve(null);
      replayXVideoBridge();
      return hlsAudio.read(video, signal, currentCacheRequest()?.source);
    },
    getVideo: () => observedVideo,
    capturePlayback: media => isHtmlMediaPage() && (Boolean(media.srcObject) || /^blob:/i.test(media.currentSrc || media.src)
      || /\.m3u8(?:[?#]|$)/i.test(media.currentSrc || media.src) || !Number.isFinite(media.duration) || media.duration > 1200),
    fallbackToPlayback: media => isXVideoPage() && (Boolean(media.srcObject) || /^blob:/i.test(media.currentSrc || media.src)),
    getModel: activeRecognitionModel,
    isSupported: () => !destroyed && isMediaSubtitlePage(),
    transcribe: transcribeAiAudioChunk,
    onCuesProgress: (cues, sessionId) => {
      if (!isCurrentAiCaptureSession(sessionId)) return;
      // 前面的稳定句可以先看先译；整片完成前不写持久缓存，也不把下载
      // 字幕入口当成完整时间轴。下个窗口的修正沿用 cue 的稳定身份。
      publishAiSubtitleCues(cues.map(cue => ({...cue, availableAtMs: 0, translationAvailableAtMs: 0})));
    },
    onTranscriptionComplete: prepareFullAiCues,
    onError: (error) => {
      if (destroyed || !mediaGuard.isCurrentAiMedia(observedVideo)) return;
      mediaGuard.clearAiSession();
      resetAiSubtitleCues(); aiSubtitleSession.reset(); aiFullPhase = 'error';
      aiFullProgress = { ...aiFullProgress, phase: 'error', progress: 0 };
      aiCaptureError = isXVideoPage() && /扫描副本.*X 视频音频|没有可复制的音频源/.test(error.message)
        ? '暂时无法生成 AI 字幕，可尝试打开帖子或刷新页面后重试'
        : /decode|解码|audio data/i.test(error.message)
        ? '当前视频音频格式暂不支持，请重试或使用桌面版 Chrome/Edge'
        : error.message;
      console.warn(isHtmlMediaPage() ? '[FluentRead] 本地媒体 AI 字幕请求失败' : '[FluentRead] X AI 完整字幕请求失败', error);
      syncXVideoCaptionSource(); updatePlayerUiState();
    },
    onStateChange: () => { syncXVideoCaptionSource(); scheduleUpdate(); updatePlayerUiState(); },
    onProgress: (progress) => {
      if (progress.phase !== 'idle' && (destroyed || !mediaGuard.isCurrentAiMedia(observedVideo))) return;
      setAiFullProgress(progress);
      if (progress.phase === 'ready') cancelAiTranscription(aiFullCapture!.getSessionId(), 'complete');
    },
    onSessionStart: (sessionId) => { if (isCurrentAiCaptureSession(sessionId)) prepareAiTranscription(sessionId); },
    onInvalidate: (reason, sessionId) => { cancelAiTranscription(sessionId, reason); },
  });

  const startFullAiSubtitleGeneration = (): boolean => {
    if (!aiFullCapture) return false;
    activeAiModel = normalizeVideoLocalTranscriptionModel(config.videoLocalModel);
    activeAiProvider = config.videoTranscriptionProvider;
    activeNativeBaseUrl = config.videoNativeAsrBaseUrl;
    aiSubtitleSession.beginGeneration(); resetAiSubtitleCues();
    aiFullPhase = 'capturing'; aiFullProgress = createAiFullProgress('capturing', 'realtime-scan'); aiCaptureError = '';
    mediaGuard.bindAiSession(observedVideo);
    persistVideoConfig({ videoTranslationEnabled: true, videoSubtitleVisible: true });
    const started = aiFullCapture.start();
    if (!started) { mediaGuard.clearAiSession(); syncXVideoCaptionSource(); updatePlayerUiState(); }
    return started;
  };

  const stopFullAiSubtitleGeneration = () => {
    mediaGuard.clearAiSession(); aiSubtitleSession.reset(); aiCaptureError = ''; aiFullCapture?.cancel();
    resetAiSubtitleCues(); aiFullPhase = 'idle'; aiFullProgress = createAiFullProgress();
    syncXVideoCaptionSource(); scheduleUpdate(); updatePlayerUiState();
  };

  const restoreCachedAiSubtitles = () => aiSubtitleSession.restoreCached();

  const updatePlayerUiState = () => {
    playerBinding?.sync();
    menuControls?.renderPlayerUiState();
  };

  const persistVideoConfig = (patch: VideoConfigPatch) => {
    // requestConfigPatch 会在返回 Promise 前乐观更新共享 config；连续点击会读取
    // 用户刚看到的状态，同时后台只在最新权威配置上合并这几个视频字段。
    void requestConfigPatch(
      patch,
      sendRuntimeMessage,
    ).catch((error) => {
      console.warn('[FluentRead] 视频字幕设置保存失败', error);
    });
  };

  const ensureNativeCaptions = () => {
    if (!isYouTubeVideoPage()) return;
    const nativeButton = document.querySelector<HTMLButtonElement>('.ytp-subtitles-button');
    if (nativeButton && nativeButton.getAttribute('aria-pressed') !== 'true') {
      nativeButton.click();
    }
  };

  const handleTimedTextMessage = (event: MessageEvent) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const validated = validateYoutubeTimedTextMessage(event.data, window.location.href);
    if (!validated) return;
    // 人工目标轨由独立时间轴消费，不能把它当作播放器的原文轨替换。
    if (humanCaptions.ownsUrl(validated.url)) return;
    const key = getTimedTextCacheKey(validated.url);
    const entry = validated;
    capturedSubtitleTracks.set(key, entry);
    // 仅原文模式不请求翻译，但仍消费原始时间轴，让自有字幕层显示完整 cue。
    if (canReadVideo()) {
      setPretranslationTrack(key, entry);
      scheduleUpdate();
    }
  };

  const downloads = createVideoSubtitleDownloads({
    config, document, location: window.location, request: (input, init) => fetch(input, init), isX: isMediaSubtitlePage, isDisposed: () => destroyed,
    isAiActive: isAiFullActive,
    isAiComplete: () => aiFullPhase === 'ready' || (!isAiFullActive() && aiCues.length === 0),
    nativeX: () => xCaptionSource.readNativeTrack(), aiCues: () => aiCues,
    captured: () => Array.from(capturedSubtitleTracks.values()).reverse(),
    human: {ready: async () => {
      if (isYouTubeVideoPage()) humanCaptions.sync(document, window.location, config.to, config.videoPreferHumanSubtitles);
      await humanCaptions.ready();
    }, at: time => humanCaptions.at(time)},
    translate: source => videoTranslator.request(source), peek: source => pretranslationConfigKey === getVideoTranslationConfigFingerprint(config) ? videoTranslator.peek(source) : undefined,
    cancelTranslations: () => videoTranslator.cancelPending(),
    contextKey: () => `${getVideoPageKey()}:${mediaGuard.epoch}`,
    confirm: (menu, preview, bilingual, signal) => confirmVideoSubtitleExport(menu, preview, bilingual, signal, videoUi), ui: videoUi, status: setVideoMenuDownloadStatus, save: (srt, language, cues) => {
      const value = menuControls.getMenuElement()?.querySelector<HTMLSelectElement>('[data-subtitle-format]')?.value;
      downloadSubtitleSrt(srt, language + (aiFullProgress.captureMode === 'playback' ? '-partial' : ''), cues, value === 'vtt' || value === 'md' ? value : 'srt');
    }, refreshButtons: updatePlayerUiState,
    remember: entry => { const key = getTimedTextCacheKey(entry.url); capturedSubtitleTracks.set(key, entry);
      if (canReadVideo()) setPretranslationTrack(key, entry); },
  });

  const aiModelSetup = createVideoAiModelSetup({
    sendMessage: sendRuntimeMessage,
    getConfiguredModel: () => normalizeVideoLocalTranscriptionModel(config.videoLocalModel),
    isNative: () => config.videoTranscriptionProvider === 'native-qwen',
    captureRequest: () => {
      // 读取或下载期间换视频、改源语言或关闭翻译时，旧结果不能启动新一轮识别。
      const pageKey = getVideoPageKey();
      const mediaEpoch = mediaGuard.epoch;
      const language = activeVideoLanguage;
      const provider = config.videoTranscriptionProvider;
      const nativeBaseUrl = config.videoNativeAsrBaseUrl;
      const regenerating = regenerateAiRequested;
      return () => !destroyed && config.on && config.videoTranslationEnabled
        && (!isAiFullActive() || (regenerating && aiFullPhase === 'ready'))
        && pageKey === getVideoPageKey() && mediaEpoch === mediaGuard.epoch && observedVideo !== null && language === activeVideoLanguage
        && provider === config.videoTranscriptionProvider && nativeBaseUrl === config.videoNativeAsrBaseUrl;
    },
    persistModel: model => persistVideoConfig({videoLocalModel: model}),
    startGeneration: () => {
      if (isAiFullActive()) stopFullAiSubtitleGeneration();
      regenerateAiRequested = false;
      startFullAiSubtitleGeneration();
    },
    setError: (message) => { aiCaptureError = message; },
    formatDownloadError: message => formatVideoAiModelDownloadError(message, getVideoUiLanguage(config.uiLanguage)),
    watchDownload: (model, listener) => import.meta.env.BROWSER === 'userscript' ? () => undefined : watchContentDownloadProgress(videoModelDownloadId(model), listener),
    onChange: () => { if (!destroyed) updatePlayerUiState(); },
  });
  const aiModelMenu = createVideoAiModelMenu({
    setup: aiModelSetup, isCurrent: () => !destroyed && canReadVideo(), mediaEpoch: () => mediaGuard.epoch,
    restoreCache: restoreCachedAiSubtitles, invalidateCache: () => aiSubtitleSession.invalidate(),
    setRegenerating: regenerate => { regenerateAiRequested = regenerate; },
    ensureEnabled: () => persistVideoConfig({videoTranslationEnabled: true, videoSubtitleVisible: true}),
    supportsLocal: () => browserCapabilities.extensionDom, setError: message => { aiCaptureError = message; },
    canSelect: () => !isAiFullActive() || aiFullPhase === 'ready',
  });

  const scheduleXNativeCaptionSync = () => {
    if (xNativeCaptionSyncTimer !== undefined) clearTimeout(xNativeCaptionSyncTimer);
    xNativeCaptionSyncTimer = setTimeout(() => {
      xNativeCaptionSyncTimer = undefined;
      if (destroyed) return;
      ensurePretranslationTrack(); syncXVideoCaptionSource(); scheduleUpdate(); schedulePretranslation();
    }, 0);
  };

  menuControls = createVideoRuntimeMenuControls({
    config,
    isDestroyed: () => destroyed,
    isMediaSubtitlePage,
    canReadVideo,
    canTranslateVideo,
    getObservedVideo: () => observedVideo,
    getPlayerTarget: () => playerLocator.getTarget(),
    getPlayerBinding: () => playerBinding ?? null,
    getSubtitleOffsetMs: () => subtitleOffsetMs,
    getPretranslationCues: () => pretranslationCues,
    getPretranslationTrackKey: () => pretranslationTrackKey,
    getProgressiveCueText: () => progressiveCue?.text || '',
    readCurrentCaptionText,
    videoTranslator,
    reading,
    downloads,
    aiModelSetup,
    aiModelMenu,
    getAiState: () => ({
      fullActive: isAiFullActive(),
      phase: aiFullPhase,
      progress: aiFullProgress,
      error: aiCaptureError,
      cuesLength: aiCues.length,
      provider: activeAiProvider,
      model: activeAiModel,
      isRestored: aiSubtitleSession.isRestored,
      isRestoring: aiSubtitleSession.isRestoring,
      finishPlaybackCapture: () => aiFullCapture?.finishPlaybackCapture() ?? false,
    }),
    persistVideoConfig,
    ensureNativeCaptions,
    ensurePretranslationTrack,
    restoreCachedAiSubtitles,
    stopFullAiSubtitleGeneration,
    openSentenceLearning,
    closeSentenceLearning,
    resetTranslationState,
    scheduleUpdate: () => scheduleUpdate(),
    schedulePretranslation: () => schedulePretranslation(),
    syncPretranslationConfig: () => syncPretranslationConfig(),
    scheduleXNativeCaptionSync,
    updatePlayerUiState,
  });
  const closeMenu = () => menuControls.closeMenu();
  const handleDocumentClick = (event: MouseEvent) => menuControls.handleDocumentClick(event);
  const handleDocumentKeydown = (event: KeyboardEvent) => menuControls.handleDocumentKeydown(event);
  const unregisterActiveModeController = registerActiveVideoSubtitleModeController(menuControls.createActiveModeController());

  const startTranslationLoop = () => {
    if (translationLoopRunning) return;

    translationLoopRunning = true;
    void (async () => {
      try {
        while (!destroyed && pendingTranslationSource) {
          const nextSource = pendingTranslationSource;
          const nextOverlay = pendingTranslationOverlay;
          pendingTranslationSource = '';
          pendingTranslationOverlay = null;
          const requestGeneration = generation, requestMediaEpoch = mediaGuard.epoch, requestVideo = observedVideo;
          try {
            const translated = await getCachedVideoTranslation(nextSource);
            if (!nextOverlay || destroyed || observedVideo?.seeking || !canTranslateVideo()
              || requestGeneration !== generation || requestMediaEpoch !== mediaGuard.epoch
              || requestVideo !== observedVideo || nextSource !== lastSource) continue;
            const result = typeof translated === 'string' ? translated.trim() : '';
            lastTranslatedSource = nextSource;
            lastTranslatedText = result;
            const shown = visibleTranslation(result, nextSource);
            const currentContainer = findCaptionContainer();
            if (!currentContainer || readCurrentCaptionText(currentContainer) !== nextSource) continue;
            if (isMediaSubtitlePage()) { renderSynchronizedXCaption(currentContainer, nextSource, result); continue; }
            if (!shown) continue;
            writeVideoCaptionText(nextOverlay, shown);
            syncTranslationOverlayPosition(currentContainer);
          } catch (error) {
            if (!destroyed && requestGeneration === generation
              && requestMediaEpoch === mediaGuard.epoch && requestVideo === observedVideo) {
              if (isMediaSubtitlePage()) {
                const container = findCaptionContainer();
                if (container && readCurrentCaptionText(container) === nextSource) renderSynchronizedXCaption(container, nextSource);
              }
              updatePlayerUiState();
              console.warn('[FluentRead] 视频字幕翻译失败', error);
            }
          }
        }
      } finally {
        translationLoopRunning = false;
      }
    })();
  };

  const commitStableCaption = (source: string, overlay: HTMLElement, container: HTMLElement) => {
    if (destroyed || readCurrentCaptionText(container) !== source || source === lastSource) return;

    lastSource = source;
    ++generation;
    lastTranslatedSource = '';
    lastTranslatedText = '';
    writeVideoCaptionText(overlay, '');
    if (container.id === VIDEO_AI_CAPTION_CONTAINER_ID || isYouTubeVideoPage()) {
      const player = playerLocator.getTarget()?.player || (isYouTubeVideoPage() ? findVideoPlayer() : null);
      if (player) {
        reading.renderCaption(player, container, isMediaSubtitlePage() ? '' : source, '');
        normalizedCaptionActive = true;
      }
    }
    const cached = videoTranslator.peek(source);
    if (cached !== undefined) {
      lastTranslatedSource = source;
      lastTranslatedText = cached;
      writeVideoCaptionText(overlay, visibleTranslation(cached, source));
      if (isMediaSubtitlePage()) renderSynchronizedXCaption(container, source, cached);
      pendingTranslationSource = '';
      pendingTranslationOverlay = null;
      syncTranslationOverlayPosition(container);
      return;
    }
    pendingTranslationSource = source;
    pendingTranslationOverlay = overlay;
    if (isMediaSubtitlePage()) renderSynchronizedXCaption(container, source);
    startTranslationLoop();
  };

  const scheduleStableCaption = (source: string, overlay: HTMLElement) => {
    if (stableCaptionTimer && stableCaptionSource === source) return;

    const startedAt = stableCaptionStartedAt ?? performance.now();
    cancelStableCaption();
    stableCaptionStartedAt = startedAt;
    stableCaptionSource = source;
    stableCaptionOverlay = overlay;
    const requestMediaEpoch = mediaGuard.epoch;
    stableCaptionTimer = setTimeout(() => {
      stableCaptionTimer = undefined;
      const nextSource = stableCaptionSource;
      const nextOverlay = stableCaptionOverlay;
      stableCaptionSource = '';
      stableCaptionOverlay = null;
      stableCaptionStartedAt = undefined;
      if (destroyed || !nextSource || requestMediaEpoch !== mediaGuard.epoch) return;

      const container = findCaptionContainer();
      const player = playerLocator.getTarget()?.player || (isYouTubeVideoPage() ? findVideoPlayer() : null);
      if (!container || !player || readCurrentCaptionText(container) !== nextSource) return;
      const currentOverlay = nextOverlay?.isConnected ? nextOverlay : getOrCreateTranslationOverlay(player);
      commitStableCaption(nextSource, currentOverlay, container);
    }, Math.min(VIDEO_CAPTION_STABILITY_MS, Math.max(0, VIDEO_CAPTION_MAX_WAIT_MS - (performance.now() - startedAt))));
  };

  const updateCaption = (syncedXContainer?: HTMLElement) => {
    if (destroyed) return;
    if (activeStudy.shouldHideSubtitles()) { resetTranslationState(); return; }
    if (isYouTubeVideoPage() && observedVideo?.seeking) { resetTranslationState(); return; }

    const container = syncedXContainer || (isMediaSubtitlePage() ? syncXVideoCaptionSource() : null) || findCaptionContainer();
    if (!container) {
      captionObserver?.disconnect();
      captionObserver = undefined;
      observedContainer = null;
      resetTranslationState();
      return;
    }

    container.classList.add('notranslate');
    applyVideoDisplayState(container);
    const displayMode = normalizeVideoSubtitleDisplayMode(config.videoSubtitleDisplayMode);
    const player = playerLocator.getTarget()?.player || (isYouTubeVideoPage() ? findVideoPlayer() : null);
    if (!player) return;
    const source = readCurrentCaptionText(container);
    const canTranslate = config.on && config.videoTranslationEnabled && config.videoSubtitleVisible !== false && displayMode !== 'original-only';
    if (!canTranslate) {
      if (config.on && config.videoTranslationEnabled && config.videoSubtitleVisible !== false
        && displayMode === 'original-only') {
        if (!source) {
          resetTranslationState();
          if (hasAdjustedTimeline()) container.classList.add(VIDEO_NORMALIZED_CAPTION_CLASS);
          return;
        }
        const youtubeSelection = isYouTubeVideoPage() && !hasAdjustedTimeline()
          ? selectYoutubeCaptionCue(pretranslationCues, source, getCurrentVideoTimeMs()) : undefined;
        if (youtubeSelection?.stale) return resetTranslationState();
        // YouTube 的滚动字幕 DOM 可能只含当前句前缀；轨道与播放时间能确认时显示完整 cue 并维护时钟与卡拉 OK 进度。
        const matchedCue = hasAdjustedTimeline() ? getAdjustedCaptionCue()
          : isYouTubeVideoPage() ? youtubeSelection?.cue || null : selectProgressiveCue(source);
        const original = matchedCue?.text || source;
        const nextCueKey = matchedCue ? getProgressiveCueKey(matchedCue) : '';
        cancelStableCaption();
        if (original === lastSource && normalizedCaptionActive && progressiveCueKey === nextCueKey
          && !(reading.enabled() && reading.state.status === 'idle')) {
          progressiveCue = matchedCue;
          if (matchedCue) startCaptionClock();
          return;
        }
        if (original !== lastSource || progressiveCueKey !== nextCueKey) {
          generation += 1; lastSource = original; lastTranslatedSource = ''; lastTranslatedText = '';
          pendingTranslationSource = ''; pendingTranslationOverlay = null;
          progressiveCueKey = nextCueKey; progressiveCue = matchedCue; progressiveTranslation = '';
        }
        if (matchedCue) startCaptionClock();
        reading.renderCaption(player, container, original, '');
        normalizedCaptionActive = true;
        return;
      }
      resetTranslationState();
      return;
    }

    const overlay = getOrCreateTranslationOverlay(player);

    if (!source) {
      resetTranslationState();
      // 手动校时的空档也属于调整后的时间轴，不能漏出未偏移的原生字幕。
      if (hasAdjustedTimeline()) container.classList.add(VIDEO_NORMALIZED_CAPTION_CLASS);
      return;
    }

    let youtubeSelection: YoutubeCueSelection | undefined;
    if (isYouTubeVideoPage() && !hasAdjustedTimeline()) {
      const cues = pretranslationCues, currentMs = getCurrentVideoTimeMs();
      youtubeSelection = {...selectYoutubeCaptionCue(cues, source, currentMs), cues, source, currentMs};
    }
    if (youtubeSelection?.stale) return resetTranslationState();
    const human = config.videoPreferHumanSubtitles && isYouTubeVideoPage()
      ? humanCaptions.at((youtubeSelection?.currentMs ?? getCurrentVideoTimeMs()) - subtitleOffsetMs) : '';
    if (human) {
      const original = youtubeSelection?.cue?.text || source;
      const key = `${original}:${human}`;
      if (key !== humanCaptionKey) {
        resetTranslationState();
        videoTranslator.cancelPending();
        humanCaptionKey = key;
      }
      normalizedCaptionActive = true;
      reading.renderCaption(player, container, original, visibleTranslation(human, original));
      return;
    }
    if (humanCaptionKey) resetTranslationState();
    if (updateProgressiveCaption(source, overlay, container, youtubeSelection)) return;

    if (progressiveCueKey) {
      clearProgressiveCaption();
      lastSource = '';
      lastTranslatedSource = '';
      lastTranslatedText = '';
      writeVideoCaptionText(overlay, '');
    }

    const compactYoutube = isYouTubeVideoPage() && (reading.enabled() || (player.clientWidth || player.getBoundingClientRect().width) <= 600 || coarsePointerQuery?.matches === true);
    if (compactYoutube) {
      normalizedCaptionActive = true;
      reading.renderCaption(player, container, source, lastTranslatedSource === source ? visibleTranslation(lastTranslatedText, source) : '');
    }
    if (source === lastSource) {
      syncTranslationOverlayPosition(container);
      const shown = lastTranslatedSource === source ? visibleTranslation(lastTranslatedText, source) : '';
      if (lastTranslatedSource === source && overlay.textContent !== shown) {
        writeVideoCaptionText(overlay, shown);
        syncTranslationOverlayPosition(container);
      }
      return;
    }

    if (isYouTubeVideoPage() && source !== stableCaptionSource) {
      // 新原文一出现就撤下上一句译文及其异步资格；请求仍可合并/预取，
      // 但不能在稳定等待期间让两种语言分别显示前后两句。
      resetTranslationState(true, true);
      reading.renderCaption(player, container, source, '');
      normalizedCaptionActive = true;
    }

    // 短暂合并同一批词更新，但连续输出不能无限重置等待。
    // 仍由单个翻译循环合并为最新待译文本，旧请求不得写回新字幕。
    if (isMediaSubtitlePage() || videoTranslator.peek(source) !== undefined) commitStableCaption(source, overlay, container);
    else scheduleStableCaption(source, overlay);
  };

  // 原生字幕更新与清理在同一轮 DOM 变更内完成，请求的稳定等待单独处理。
  const scheduleUpdate = () => updateCaption();

  let clockAdjustedCueKey = '';
  const captionClock = createVideoCaptionClock({
    getVideo: () => observedVideo,
    isActive: () => !destroyed && document.visibilityState !== 'hidden' && canReadVideo()
      && (isMediaSubtitlePage() || hasAdjustedTimeline() || Boolean(progressiveCue)),
    onTick: (video) => {
      if (hasAdjustedTimeline()) {
        const cue = getAdjustedCaptionCue();
        const key = cue ? getProgressiveCueKey(cue) : '';
        if (key !== clockAdjustedCueKey) { clockAdjustedCueKey = key; updateCaption(); }
      } else if (isMediaSubtitlePage()) {
        xCaptionSource.sync(updateCaption);
      } else if (progressiveCue && (video.currentTime * 1000 < progressiveCue.startMs
        || video.currentTime * 1000 >= progressiveCue.startMs + progressiveCue.durationMs)) {
        updateCaption();
      }
    },
  });
  const stopCaptionClock = () => { captionClock.stop(); clockAdjustedCueKey = ''; };
  const startCaptionClock = () => captionClock.start();

  const videoTimelineEventNames = ['loadstart', 'timeupdate', 'seeking', 'seeked', 'emptied', 'loadedmetadata', 'resize', 'durationchange', 'play', 'pause', 'ended', 'ratechange'];
  const handleVideoTimelineEvent = (event: Event) => {
    const target = event.target as HTMLMediaElement | null;
    if (!target || !['VIDEO', 'AUDIO'].includes(target.tagName)) return;
    if (target !== observedVideo || event.type === 'loadstart' || event.type === 'loadedmetadata' || event.type === 'emptied') syncVideoElement();
    if (target !== observedVideo) return;
    if (event.type === 'loadedmetadata') restoreSavedVideoPosition();
    if (isYouTubeVideoPage() && ['seeking', 'emptied', 'ended'].includes(event.type)) resetTranslationState();
    const syncedX = isMediaSubtitlePage() ? syncXVideoCaptionSource() : null;
    if (target.paused || target.ended) stopCaptionClock();
    else startCaptionClock();
    if (event.type === 'seeked') abortStaleSeekPrefetches();
    if (['loadedmetadata', 'seeked', 'play', 'ratechange'].includes(event.type)) ensurePretranslationTrack();
    schedulePretranslation(['loadedmetadata', 'seeked', 'play', 'ratechange'].includes(event.type));
    if (document.visibilityState === 'hidden' && isElementInPictureInPicture(document, observedVideo)) nativeFullscreen.sync();
    updateCaption(syncedX || undefined);
  };

  const stopUiSyncTimer = () => { if (uiSyncTimer !== undefined) window.clearInterval(uiSyncTimer); uiSyncTimer = undefined; };
  const startUiSyncTimer = () => { if (!destroyed && config.on && isSupportedVideoPage() && document.visibilityState !== 'hidden' && uiSyncTimer === undefined) uiSyncTimer = window.setInterval(syncPlayerUi, 1000); };
  const handleVideoVisibilityChange = () => {
    if (document.visibilityState === 'hidden') { stopCaptionClock(); stopUiSyncTimer(); return; }
    startUiSyncTimer(); syncPlayerUi(); scheduleSubtitleLayout();
  };
  const handlePageShow = () => { startUiSyncTimer(); syncPlayerUi(); scheduleSubtitleLayout(); };

  const observeCaptionContainer = () => {
    if (!canReadVideo()) {
      captionObserver?.disconnect(); captionObserver = undefined; observedContainer = null;
      const container = findCaptionContainer();
      if (container) applyVideoDisplayState(container);
      return;
    }
    const container = findCaptionContainer();
    if (!container) {
      captionObserver?.disconnect();
      captionObserver = undefined;
      observedContainer = null;
      resetTranslationState();
      return;
    }
    if (container === observedContainer && container.isConnected) {
      applyVideoDisplayState(container);
      return;
    }

    captionObserver?.disconnect();
    observedContainer = container;
    container.classList.add('notranslate');
    applyVideoDisplayState(container);
    // 合成 AI 容器由 cue 和播放器时间事件直接驱动；观察并改写自己的
    // textContent 会形成约 120ms 一次的自触发循环。
    if (container.id !== VIDEO_AI_CAPTION_CONTAINER_ID) {
      captionObserver = new MutationObserver(scheduleUpdate);
      captionObserver.observe(container, { childList: true, subtree: true, characterData: true });
    }
    scheduleUpdate();
  };

  const syncPretranslationConfig = () => {
    const nextPretranslationConfigKey = getVideoTranslationConfigFingerprint(config);
    if (nextPretranslationConfigKey === pretranslationConfigKey) return;
    pretranslationConfigKey = nextPretranslationConfigKey;
    closeSentenceLearning();
    humanCaptions.clear();
    downloads.cancel();
    clearPretranslationState(false);
  };

  const syncPlayerUi = () => {
    if (destroyed) return;
    const nextVideoPageKey = getVideoPageKey();
    if (nextVideoPageKey !== videoPageKey && !isMediaSubtitlePage()) {
      closeSentenceLearning();
      videoPageKey = nextVideoPageKey;
      downloads.cancel();
      captionObserver?.disconnect(); captionObserver = undefined; observedContainer = null;
      humanCaptions.clear(); capturedSubtitleTracks.clear();
      xSubtitleLoader.reset(); hlsAudio.reset(); xSubtitleCues = []; aiCues = [];
      stopFullAiSubtitleGeneration(); clearPretranslationState(true); resetTranslationState();
    }
    videoPageKey = nextVideoPageKey;
    syncNativeCaptionVisibility();
    if (!(config.on && config.videoTranslationEnabled)) closeSentenceLearning();
    if (!isSupportedVideoPage() || !config.on) {
      humanCaptions.clear();
      observeSubtitleLayout(null, null);
      playerBinding?.sync();
      stopCaptionClock(); stopUiSyncTimer();
      xCaptionSource.restoreTracks();
      closeMenu();
      menuControls.clearElements();
      removeTranslationOverlay();
      nativeFullscreen.sync();
      return;
    }
    syncPretranslationConfig();
    syncVideoElement();
    syncNativeCaptionVisibility();
    nativeFullscreen.sync();
    const learningTarget = playerLocator.getTarget();
    if (learning.isOpen() && (learningTarget ? !learning.syncPlayer(learningTarget.player, learningTarget.video) : !learning.isConnected())) closeSentenceLearning();
    restoreSavedVideoPosition();
    startCaptionClock(); startUiSyncTimer();
    const layoutTarget = config.videoTranslationEnabled && config.videoSubtitleVisible !== false ? playerLocator.getTarget() : null;
    observeSubtitleLayout(layoutTarget?.player || null, layoutTarget?.video || null);
    ensurePretranslationTrack();
    const syncedX = isMediaSubtitlePage() ? syncXVideoCaptionSource() : null;
    observeCaptionContainer();
    updatePlayerUiState();
    // 某些播放器实现不会稳定派发 timeupdate；复用已有的播放器同步
    // 周期校正当前 cue，避免原生字幕 DOM 落后一整句时译文一直停留在旧句。
    updateCaption(syncedX || undefined);
    schedulePretranslation();
    syncTranslationOverlayPosition(observedContainer);
  };

  playerBinding = createVideoPlayerBinding({
    locator: playerLocator,
    getState: () => ({enabled: !destroyed && config.on && config.videoTranslationEnabled && isSupportedVideoPage(),
      progress: isAiFullActive() && aiFullPhase !== 'ready' ? aiFullProgress.progress : null}),
    createButton: () => menuControls.createPlayerButton(),
    createMenu: target => menuControls.createPlayerMenu(target.player),
  });
  const unsubscribePlayer = playerLocator.subscribe(() => syncPlayerUi());
  const unsubscribeFullscreen = onFullscreenChange(document, scheduleSubtitleLayout);
  document.addEventListener('click', handleDocumentClick, true);
  window.addEventListener('keydown', handleDocumentKeydown, true);
  document.addEventListener('visibilitychange', handleVideoVisibilityChange);
  window.addEventListener('resize', scheduleSubtitleLayout);
  window.addEventListener('orientationchange', scheduleSubtitleLayout);
  window.addEventListener('pageshow', handlePageShow);
  window.visualViewport?.addEventListener('resize', scheduleSubtitleLayout);
  window.visualViewport?.addEventListener('scroll', scheduleSubtitleLayout);
  videoTimelineEventNames.forEach((eventName) => document.addEventListener(eventName, handleVideoTimelineEvent, true));
  window.addEventListener('message', handleTimedTextMessage);
  window.addEventListener('message', handleXSubtitleResourceMessage);
  syncPlayerUi();
  // MAIN-world 桥在 document_start 捕获，而本 runtime 会等待配置与 DOM 就绪。
  // 先完成监听和页面状态初始化，再取回早到响应，避免滚动历史落入无时间轴回退。
  if (isYouTubeVideoPage()) document.dispatchEvent(new CustomEvent(YOUTUBE_BRIDGE_REPLAY_EVENT));

  const unsubscribeConfig = subscribeConfig((nextConfig) => {
    reading.syncConfig(nextConfig);
    const nextOffset = normalizeVideoSubtitleOffsetMs(nextConfig.videoSubtitleOffsetMs);
    if (nextOffset !== subtitleOffsetMs) {
      subtitleOffsetMs = nextOffset;
      activeStudy.setSubtitleOffsetMs(nextOffset);
      resetTranslationState();
      schedulePretranslation();
    }
    const subtitlesEnabled = nextConfig.on && nextConfig.videoTranslationEnabled;
    const subtitlesVisible = subtitlesEnabled && nextConfig.videoSubtitleVisible !== false;
    const newlyEnabled = subtitlesVisible && !subtitlesPreviouslyVisible;
    subtitlesPreviouslyVisible = subtitlesVisible;
    if (!subtitlesEnabled) aiSubtitleSession.invalidate();
    const nextAiModel = normalizeVideoLocalTranscriptionModel(nextConfig.videoLocalModel);
    if (nextAiModel !== activeAiModel || nextConfig.videoSourceLanguage !== activeVideoLanguage
        || nextConfig.videoTranscriptionProvider !== activeAiProvider || nextConfig.videoNativeAsrBaseUrl !== activeNativeBaseUrl) {
      if (nextConfig.videoSourceLanguage !== activeVideoLanguage
          || nextConfig.videoTranscriptionProvider !== activeAiProvider
          || nextConfig.videoNativeAsrBaseUrl !== activeNativeBaseUrl) {
        aiModelSetup.reset();
      }
      aiSubtitleSession.invalidate();
      if (activeVideoLanguage !== nextConfig.videoSourceLanguage) {
        // 新语言必须重新选择 HLS 字幕资源，不能复用上一语言的 visited 集合或混合时间轴。
        xSubtitleLoader.reset();
        xSubtitleCues = [];
        capturedSubtitleTracks.clear();
        clearPretranslationState(true);
        if (isMediaSubtitlePage()) replayXVideoBridge();
      }
      activeVideoLanguage = nextConfig.videoSourceLanguage;
      const captureWasActive = isAiFullActive();
      activeAiModel = nextAiModel;
      activeAiProvider = nextConfig.videoTranscriptionProvider;
      activeNativeBaseUrl = nextConfig.videoNativeAsrBaseUrl;
      if (captureWasActive) {
        // 模型切换会改变 Worker session；旧模型结果必须立刻作废，不能与
        // 新模型的滑窗混进同一条稳定时间轴。
        stopFullAiSubtitleGeneration();
        aiCues = [];
        setPretranslationTrack('ai:capture', { url: 'ai:capture', cues: [] });
        aiCaptureError = '识别设置已更改，请重新请求 AI 字幕';
        resetTranslationState();
      }
    }
    syncPretranslationConfig();
    const displayMode = normalizeVideoSubtitleDisplayMode(nextConfig.videoSubtitleDisplayMode);
    if (!nextConfig.on || !nextConfig.videoTranslationEnabled || nextConfig.videoSubtitleVisible === false) {
      if (!nextConfig.on || !nextConfig.videoTranslationEnabled) {
        humanCaptions.clear(); downloads.cancel(); aiModelSetup.reset();
        if (isAiFullActive()) stopFullAiSubtitleGeneration();
      }
      clearPretranslationState(false, true);
      syncPlayerUi(); karaoke.sync();
      return;
    }
    if (canReadVideo() && displayMode === 'original-only') {
      pretranslationController.clear();
      videoTranslator.cancelPending();
      syncPlayerUi(); karaoke.sync();
      if (newlyEnabled && isMediaSubtitlePage()) void restoreCachedAiSubtitles();
      return;
    }
    syncPlayerUi(); karaoke.sync();
    if (newlyEnabled && isMediaSubtitlePage()) void restoreCachedAiSubtitles();
  });

  return () => {
    destroyed = true; unregisterActiveModeController(); clearVideoSubtitleModeNotice(); disposeStudyEnhancements();
    reading.destroy();
    learning.destroy();
    learningPlacement.dispose();
    aiModelSetup.reset(); karaoke.destroy();
    nativeCaptionVisibility.destroy();
    humanCaptions.clear();
    downloads.destroy();
    nativeFullscreen.destroy();
    aiSubtitleSession.dispose();
    transcriptCache.dispose();
    aiRequests.dispose();
    unsubscribePlayer();
    const activeMenu = menuControls.getMenuElement();
    if (activeMenu) setVideoMenuDownloadStatus(activeMenu, '');
    playerBinding?.destroy();
    playerLocator.destroy();
    htmlMediaHost?.destroy();
    xSubtitleLoader.reset();
    hlsAudio.reset();
    mediaGuard.reset();
    pretranslationController.destroy();
    videoTranslator.clear();
    generation += 1;
    pendingTranslationSource = '';
    pendingTranslationOverlay = null;
    if (mediaMissingTimer) clearTimeout(mediaMissingTimer);
    if (xNativeCaptionSyncTimer !== undefined) clearTimeout(xNativeCaptionSyncTimer);
    cancelStableCaption();
    clearPretranslationState(true);
    stopCaptionClock();
    xCaptionSource.restoreTracks();
    observedVideo = null;
    stopUiSyncTimer();
    captionObserver?.disconnect();
    subtitleLayout.destroy();
    unsubscribeConfig();
    unsubscribePersonalCorrections();
    unsubscribeFullscreen();
    document.removeEventListener('click', handleDocumentClick, true);
    window.removeEventListener('keydown', handleDocumentKeydown, true);
    document.removeEventListener('visibilitychange', handleVideoVisibilityChange);
    window.removeEventListener('resize', scheduleSubtitleLayout);
    window.removeEventListener('orientationchange', scheduleSubtitleLayout);
    window.removeEventListener('pageshow', handlePageShow);
    window.visualViewport?.removeEventListener('resize', scheduleSubtitleLayout);
    window.visualViewport?.removeEventListener('scroll', scheduleSubtitleLayout);
    videoTimelineEventNames.forEach((eventName) => document.removeEventListener(eventName, handleVideoTimelineEvent, true));
    window.removeEventListener('message', handleTimedTextMessage);
    window.removeEventListener('message', handleXSubtitleResourceMessage);
    aiFullCapture?.destroy();
    document.getElementById(VIDEO_AI_CAPTION_CONTAINER_ID)?.remove();
    closeMenu();
    document.querySelectorAll(`#${VIDEO_TRANSLATION_BUTTON_ID}, #${VIDEO_TRANSLATION_MENU_ID}`).forEach((node) => node.remove());
    removeTranslationOverlay();
    document.querySelectorAll(VIDEO_CAPTION_CONTAINER_SELECTOR).forEach((node) => {
      node.classList.remove('notranslate', VIDEO_DISPLAY_TRANSLATION_ONLY_CLASS, VIDEO_DISPLAY_ORIGINAL_ONLY_CLASS, VIDEO_DISPLAY_HIDDEN_CLASS, VIDEO_NORMALIZED_CAPTION_CLASS);
      node.removeAttribute('data-fluent-read-video-display-mode');
    });
    style.remove();
  };
}
