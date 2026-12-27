/**
 * @file src/features/video-subtitle/content/runtime.ts
 * 文件职责：装配 HTML 音视频、站点视频及会议字幕运行时，并协调 YouTube/X 原生字幕、FluentRead 原文与双语显示层、目标语言人工轨、逐条翻译、校时、菜单、非 X 站点的完整句学习与下载；挂载后接收 YouTube 桥回放的早到时间轴；菜单关闭字幕时保留播放器入口，设置中心关闭功能时移除入口；独立管理 YouTube 播放器的原生字幕隐藏所有权，切句不释放，离开或关闭功能时恢复。
 * 主要内容：经 platformRuntimeLoader 懒加载非 YouTube/X 平台字幕与 B 站本地 AI 适配器；委托 runtimeAiController 管理 X/HTML 媒体 AI 会话与按需加载的采集工具包；委托 runtimeTranslationPipeline 管理字幕防抖、渐进式整句对齐与单飞翻译循环；保留 YouTube/X 轨道优先、学习面板、读音会话（注入 getCurrentTimeMs）、预翻译、校时、全屏/画中画与 BFCache 生命周期清理。
 * 模块边界：本文件只在 content 页面编排，不静态导入 platformRuntime、B 站音频模块或重型 AI 采集模块；不拦截 fetch/XHR 也不实现翻译 provider，翻译经统一 service client。
 */
import {createHtmlMediaHost, mountWhenHtmlMediaPresent} from './htmlMedia';
import {createApp, h, shallowReactive} from 'vue';
import {createUiI18nPlugin} from '@/src/ui/i18n';
import {isElementInPictureInPicture, onFullscreenChange} from '@/src/platform/dom/fullscreen';
import {createNativeFullscreenSubtitles} from './nativeFullscreen';
import {computeSeekKeepSources, createVideoCaptionClock} from './captionClock';
import {isOwnedPlatformMutationNode} from './platformCaptionLifecycle';
import {createCaptionFetchBackoff} from './retryBackoff';
import {createSavedVideoPositionRestorer, createVideoStudyEnhancements, getVideoLearningSource, type MutableVideoSentenceLearningProps} from './sentenceLearningHost';
import {createVideoSentenceLearningSession} from './sentenceLearningSession';
import {createVideoLearningPlacementOwner} from './sentenceLearningPlacement';
import sentenceLearningStyles from '../ui/videoSentenceLearning.css?inline';
import browser from 'webextension-polyfill';
import {sendRuntimeMessage} from '@/src/platform/browser/runtimeMessages';
import {
  VIDEO_AI_CAPTION_CONTAINER_ID, VIDEO_CAPTION_CONTAINER_SELECTOR,
  VIDEO_TRANSLATION_BUTTON_ID, VIDEO_TRANSLATION_MENU_ID, VIDEO_DISPLAY_TRANSLATION_ONLY_CLASS, VIDEO_DISPLAY_ORIGINAL_ONLY_CLASS,
  VIDEO_DISPLAY_HIDDEN_CLASS, VIDEO_NORMALIZED_CAPTION_CLASS,
  normalizeVideoSubtitleDisplayMode, getTimedTextCacheKey, isOriginalTimedTextUrl, downloadSubtitleSrt,
  isYouTubeVideoPage, isXVideoPage, isXHostPage, isSupportedVideoPage, isHtmlMediaPage,
  readVisibleCaptionText, findCaptionContainer, findVideoPlayer, getVideoPageKey, markVideoUi, videoUi,
  removeTranslationOverlay, readVideoPlaybackTimeMs,
  syncTranslationOverlayPosition, applyVideoDisplayState, installVideoSubtitleStyle,
  getVideoUiLanguage, localizeVideoUiText, createVideoSubtitleKaraoke,
} from './ui';
import {XCaptionSource} from './xCaptionSource';
import {XHlsAudioReader} from './hlsAudioRuntime';
import {XSubtitleLoader} from './xSubtitleLoader';
import {createVideoTranslationConfigFingerprintMemoizer, onVideoTranslationCacheCleared, VideoTranslationCache} from './translationCache';
import {createVideoTrackCacheHydrator} from './trackCacheHydration';
import {createVideoReadingPlayer} from './readingAnnotationPlayer';
import {VideoPretranslationController, filterStabilizedPretranslationCues} from './pretranslationController';
import {buildAsrTranslationTrack} from './sentenceTimeline';
import {selectVideoSubtitleCueAtOffset, findProgressiveVideoCaptionCue} from './subtitleLogic';
import {config, requestConfigPatch, subscribeConfig} from '@/src/services/config/store';
import {type Config, normalizeVideoSubtitleOffsetMs} from '@/src/core/config/model';
import {translateVideoText} from '@/src/services/translation/client';
import {getVideoSubtitleBatchSize, translateVideoTextBatchWithFallback} from './videoBatchTranslate';
import {subscribeVideoReadingMemoryChanges, translateVideoSubtitleWithMemory, translateVideoSubtitlesBatchWithMemory} from './readingMemory';
import {finalizeVideoSubtitleCues, parseYoutubeTimedTextResponse, type VideoSubtitleCue} from './youtubeSubtitleData';
import {consumeYoutubeBridgeMessage, createYoutubeTrackStore, resolveYoutubeTimedTextUrl} from './youtubeTrackHelpers';
import {hasCourseraCourseTrack, mountCourseraWithTrackUpgrade} from './courseraTrackUpgrade';
import {YOUTUBE_BRIDGE_REPLAY_EVENT} from './youtubeTimedTextBridgeCore';
import {getVideoPretranslationWindowMs} from './serviceProfile';
import {createHtmlHlsSubtitleDiscoverer, isSameXVideoPage, mergeSubtitleCuesIncremental, parseXVideoBridgeMessage, X_VIDEO_MEDIA_RESOURCES_MESSAGE} from './xVideoSubtitleData';
import {browserCapabilities} from '@/src/platform/browser/capabilities';
import {setVideoMenuDownloadStatus, syncVideoPlayerMenuLayout} from './playerMenu';
import {createVideoRuntimeMenuControls, type VideoRuntimeMenuControls} from './runtimeMenuControls';
import {createVideoRuntimeAiController} from './runtimeAiController';
import {createRuntimeTranslationPipeline, getProgressiveCueKey} from './runtimeTranslationPipeline';
import {isVideoSubtitleInTargetLanguage} from './subtitleLanguage';
import {createVideoPlayerLocator} from './videoPlayerLocator';
import {createVideoPlayerBinding, type VideoPlayerBinding} from './videoPlayerBinding';
import {getVideoTranscriptionCacheRequest, getVideoTranscriptionMediaTransition, VideoMediaSwitchGuard} from './transcriptionCacheClient';
import type {VideoAiSubtitleCacheSource} from '../transcriptionCache';
import {getCaptionPlatform} from './platforms';
import {createYoutubeNativeCaptionVisibility} from './youtubeNativeCaptionVisibility';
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
    else { const previous = dispose; dispose = undefined; previous?.(); }
  };
  const unsubscribe = subscribeConfig(sync);
  sync();
  return () => { unsubscribe(); const previous = dispose; dispose = undefined; previous?.(); };
}

/** HTML 媒体和 X 共用原生 TextTrack / 本地识别来源；桥接请求仍限定原站点。 */
const isMediaSubtitlePage = () => isXVideoPage() || isHtmlMediaPage();

function mountVideoSubtitleRuntime(): () => void {
  const platform = getCaptionPlatform(window.location);
  const startPlatform = () => {
    let cancelled = false;
    let disposePlatform: (() => void) | undefined;
    const fail = (err: unknown) => { console.warn('[FluentRead] 平台字幕运行时加载失败', err); };
    void import('./platformRuntimeLoader').then(({startLazyPlatformCaptions}) => {
      if (cancelled) return;
      disposePlatform = startLazyPlatformCaptions({
        platform: platform!,
        document,
        window,
        config,
        subscribe: subscribeConfig,
        translate: translateVideoText,
        translateBatch: translateVideoTextBatchWithFallback,
        patch: patch => { void requestConfigPatch(patch, sendRuntimeMessage).catch(() => undefined); },
        label: text => localizeVideoUiText(text, getVideoUiLanguage(config.uiLanguage)),
        download: downloadSubtitleSrt,
        iconUrl: browser.runtime.getURL('icon/128.png'),
        openSettings: () => { void sendRuntimeMessage({type: 'openOptionsPage', section: 'settings-video'}).catch(() => undefined); },
        onError: fail,
      });
    }).catch(error => {
      if (!cancelled) fail(error);
    });
    return () => {
      cancelled = true;
      const previous = disposePlatform;
      disposePlatform = undefined;
      previous?.();
    };
  };
  // Coursera 只在播放器已发布可读取的完整轨时使用课程入口，未就绪时监听异步 track 挂载后升级。
  if (platform && platform !== 'coursera') return startPlatform();
  if (import.meta.env.BROWSER !== 'userscript' && platform === 'coursera') {
    if (hasCourseraCourseTrack(document, window.location.href)) return startPlatform();
    return mountCourseraWithTrackUpgrade(document, () => window.location.href, mountFallbackVideoSubtitleRuntime, startPlatform);
  }
  return mountFallbackVideoSubtitleRuntime();
}

function mountFallbackVideoSubtitleRuntime(): () => void {
  // X 是 SPA：内容脚本可能先在 /home 加载，之后才无刷新进入 /status。
  // 在 X 域常驻控制器，信息流、个人主页和帖子共用当前视频定位。
  if (!isSupportedVideoPage() && !isXHostPage()) return () => undefined;

  const style = installVideoSubtitleStyle();
  if (!isXVideoPage()) style.textContent += sentenceLearningStyles;
  let destroyed = false;
  let videoPageKey = getVideoPageKey();
  let uiSyncTimer: number | undefined;
  let captionObserver: MutationObserver | undefined;
  let observedContainer: HTMLElement | null = null;
  const nativeCaptionVisibility = createYoutubeNativeCaptionVisibility();
  let menuControls!: VideoRuntimeMenuControls;
  let subtitleOffsetMs = normalizeVideoSubtitleOffsetMs(config.videoSubtitleOffsetMs);
  const capturedSubtitleTracks = new TimedTextTrackCache(() => pretranslationTrackKey);
  const youtubeTrackStore = createYoutubeTrackStore();
  const humanCaptions = new YoutubeHumanCaptions((input, init) => fetch(input, init), () => { if (!destroyed) { resetTranslationState(); scheduleUpdate(); nativeFullscreen.sync(); } }, {trackStore: youtubeTrackStore});
  const getTarget = () => playerLocator.getTarget();
  const targetPlayer = () => getTarget()?.player || null;
  const resolvePlayer = () => targetPlayer() || (isYouTubeVideoPage() ? findVideoPlayer() : null);
  const loc = window.location;
  const srcCtx = () => reading.sourceContext;
  const vidOn = () => config.on && config.videoTranslationEnabled;
  const vidVis = () => vidOn() && config.videoSubtitleVisible !== false;
  const vidSrcLang = () => isMediaSubtitlePage() ? config.videoSourceLanguage : undefined;
  const videoMemoryPorts = () => ({getHref: () => loc.href, getSourceLanguageFallback: () => config.from, getTargetLanguage: () => config.to, getCues: () => asrTrack?.context ?? pretranslationCues, translate: translateVideoText, translateBatch: translateVideoTextBatchWithFallback, config, serviceId: config.videoService || config.service});
  const translateSubtitleWithMemory = (text: string, signal?: AbortSignal, sourceLang?: string, prefetch?: boolean): Promise<string> => translateVideoSubtitleWithMemory(text, signal, sourceLang, videoMemoryPorts(), prefetch === undefined ? undefined : {prefetch});
  const videoTranslator = new VideoTranslationCache((text, signal, prefetch) => translateSubtitleWithMemory(text, signal, vidSrcLang(), prefetch), {translateBatch: (texts, signal, prefetch, onSegment) => translateVideoSubtitlesBatchWithMemory(texts, signal, vidSrcLang(), videoMemoryPorts(), {prefetch}, undefined, onSegment)});
  const trackCacheHydrator = createVideoTrackCacheHydrator({
    getConfig: () => config, getSourceLanguage: vidSrcLang,
    isActive: () => !destroyed && canTranslateVideo(), getTrackContext: () => `${pretranslationTrackKey}:${pretranslationCacheVersion}:${mediaGuard.epoch}`,
    hydrate: entries => videoTranslator.hydrate(entries), getCacheSize: () => videoTranslator.size, onHydrated: () => { scheduleUpdate(); nativeFullscreen.sync(); },
  });
  const clearVideoCacheAndRerender = () => { if (!destroyed) { trackCacheHydrator.cancel(); videoTranslator.clear(); resetTranslationState(); scheduleUpdate(); nativeFullscreen.sync(); } };
  const unsubscribePersonalCorrections = subscribeVideoReadingMemoryChanges(clearVideoCacheAndRerender);
  const unsubscribeCacheCleared = onVideoTranslationCacheCleared(clearVideoCacheAndRerender);
  let observedVideo: HTMLMediaElement | null = null;
  const learningPlacement = createVideoLearningPlacementOwner(() => config.videoSentenceLearningAppearance, subscribeConfig);
  const restorePosition = createSavedVideoPositionRestorer(), restoreSavedVideoPosition = () => { if (isMediaSubtitlePage() && observedVideo) restorePosition.restore(observedVideo, loc, document); };
  const {activeStudy, dispose: disposeStudyEnhancements} = createVideoStudyEnhancements({
    isDestroyed: () => destroyed, getVideo: () => observedVideo, isEnabled: () => !destroyed && vidOn() && canReadVideo(),
    getSubtitleOffsetMs: () => subtitleOffsetMs, getCurrentTimeMs: () => getCurrentVideoTimeMs(), getCues: () => pretranslationCues,
    setSubtitleOffsetMs: (nextOffset) => { subtitleOffsetMs = nextOffset; resetTranslationState(); schedulePretranslation(); persistVideoConfig({videoSubtitleOffsetMs: nextOffset}); },
    getTranslation: (text) => videoTranslator.peek(text) ?? pipeline.getLastTranslatedText(), getLanguages: () => ({sourceLanguage: srcCtx().getLanguage() || config.from, targetLanguage: config.to}),
    onBlindModeVisibilityChange: (hidden) => { if (hidden) resetTranslationState(); else scheduleUpdate(); }, onLoadDroppedSubtitles: (fileName, cues) => { const entry = {url: `dropped:${fileName}`, cues}; capturedSubtitleTracks.set('dropped:subtitle', entry); if (isMediaSubtitlePage()) xSubtitleCues = cues; setPretranslationTrack('dropped:subtitle', entry); scheduleUpdate(); updatePlayerUiState(); },
  });
  const reading = createVideoReadingPlayer({
    getPlayer: resolvePlayer, canRead: () => canReadVideo(),
    getCurrentTimeMs: () => getCurrentVideoTimeMs(),
    getSourceContext: () => ({key: pretranslationTrackKey, captured: capturedSubtitleTracks.get(pretranslationTrackKey), cues: pretranslationCues}),
    nativeSync: () => nativeFullscreen.sync(), scheduleLayout: () => scheduleSubtitleLayout(), updateMenu: () => updatePlayerUiState(),
    updateCaption: () => { pipeline.clearLastSource(); scheduleUpdate(); }, resetCaption: (preserveReading) => resetTranslationState(false, preserveReading),
  });
  const learning = createVideoSentenceLearningSession({markUi: markVideoUi, place: learningPlacement.place,
    load: async () => (await import('../ui/VideoSentenceLearning.vue')).default,
    mount: (view, host, props) => {const app = createApp({render: () => h(view, props)}); app.use(createUiI18nPlugin({uiRoot: null})); try {app.mount(host);} catch (error) {app.unmount(); throw error;} return () => app.unmount();},
    readTarget: () => {const target = getTarget(); return target?.video === observedVideo ? target : null;},
    canOpen: () => !destroyed && !isXVideoPage() && canReadVideo() && (!ai.isActive() || ai.getPhase() === 'ready' || ai.getProgress().captureMode === 'playback'),
    readProps: ({video}, onClose) => shallowReactive<MutableVideoSentenceLearningProps>({...getVideoLearningSource(video, loc, document), video, cues: srcCtx().getCues(),
      sourceLanguage: srcCtx().getLanguage() || config.from, targetLanguage: config.to, onClose, readingSession: reading.session,
      translate: (text, signal) => translateSubtitleWithMemory(text, signal, srcCtx().getLanguage() || undefined),
    }),
  });
  const closeSentenceLearning = learning.close;
  const openSentenceLearning = learning.open;
  const subtitleLayout = createSubtitleLayoutObserver(() => {
    const target = getTarget();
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
  const htmlHlsSubtitles = createHtmlHlsSubtitleDiscoverer({pageOrigin: () => loc.origin, fetchText: (url, opts) => readVideoCaptionText(url, fetch, opts), isActive: () => !destroyed && isHtmlMediaPage() && !isXVideoPage(), getCurrentTimeMs: () => getCurrentVideoTimeMs(), onCues: (url, cues) => appendXSubtitleCues(url, cues)});
  const pretranslationTrackBackoff = createCaptionFetchBackoff();
  const coarsePointerQuery = typeof window.matchMedia === 'function' ? window.matchMedia('(pointer: coarse)') : null;
  let pretranslationTrackKey = '';
  let pretranslationCues: VideoSubtitleCue[] = [];
  let asrTrack: ReturnType<typeof buildAsrTranslationTrack> | undefined;
  const translationCues = () => asrTrack?.phrases ?? pretranslationCues;
  const translationCue = (cue: VideoSubtitleCue | null) => cue && (asrTrack?.byCue.get(cue) ?? cue);
  let pretranslationCacheVersion = 0;
  const readConfigFingerprint = createVideoTranslationConfigFingerprintMemoizer();
  let pretranslationConfigKey = readConfigFingerprint(config);
  let observedMediaSource = '';
  let observedStableMediaKey = '';
  let observedMediaIdentity: VideoAiSubtitleCacheSource | null = null;
  const mediaGuard = new VideoMediaSwitchGuard();
  const replayXVideoBridge = () => mediaGuard.runBridgeReplay(() => document.dispatchEvent(new CustomEvent(YOUTUBE_BRIDGE_REPLAY_EVENT)));
  let mediaMissingTimer: ReturnType<typeof setTimeout> | undefined;
  let xNativeCaptionSyncTimer: ReturnType<typeof setTimeout> | undefined;
  const htmlMediaHost = isHtmlMediaPage() ? createHtmlMediaHost(scheduleSubtitleLayout) : null;
  const playerLocator = createVideoPlayerLocator(htmlMediaHost ? {includeAudio: true, getPlayer: htmlMediaHost.getPlayer} : {});
  let playerBinding: VideoPlayerBinding | undefined;
  let subtitlesPreviouslyVisible = vidVis();
  const hlsAudio = new XHlsAudioReader();
  const xSubtitleLoader = new XSubtitleLoader({
    fetch: (url, options) => fetch(url, {...options, credentials: 'omit'}),
    language: () => config.videoSourceLanguage,
    onCues: (url, cues) => appendXSubtitleCues(url, cues),
  });
  const xSubtitleTrackKey = 'x:captions';
  let xSubtitleCues: VideoSubtitleCue[] = [];

  const xCaptionSource = new XCaptionSource(() => ({
    video: observedVideo, player: getTarget()?.player, aiActive: ai.isActive(), aiCues: ai.getCues(),
    enabled: vidVis(),
    sidecarCues: pretranslationTrackKey.startsWith('x:') ? pretranslationCues : [], language: config.videoSourceLanguage,
  }));
  const syncXVideoCaptionSource = () => xCaptionSource.sync();

  const canReadVideo = vidVis;
  const canTranslateVideo = () => canReadVideo() && normalizeVideoSubtitleDisplayMode(config.videoSubtitleDisplayMode) !== 'original-only';

  const syncNativeCaptionVisibility = () => {
    const nextPlayer = vidOn() && isYouTubeVideoPage() ? targetPlayer() : null;
    nativeCaptionVisibility.sync(nextPlayer);
  };

  const getCurrentVideoTimeMs = () => readVideoPlaybackTimeMs(resolvePlayer(), observedVideo);
  const hasAdjustedTimeline = () => subtitleOffsetMs !== 0 && pretranslationCues.length > 0;
  const getAdjustedCaptionCue = () => selectVideoSubtitleCueAtOffset(pretranslationCues, getCurrentVideoTimeMs(), subtitleOffsetMs);
  const karaoke = createVideoSubtitleKaraoke(() => canReadVideo() ? observedVideo : null,
    () => pipeline.getProgressiveCue() || getAdjustedCaptionCue(), () => subtitleOffsetMs);
  const readCurrentCaptionText = (container: Element | null): string => {
    if (!container) return '';
    if (!hasAdjustedTimeline()) return readVisibleCaptionText(container);
    if (isYouTubeVideoPage() && document.querySelector('.ytp-subtitles-button')?.getAttribute('aria-pressed') === 'false') return '';
    if (isXVideoPage() && !ai.isActive() && !xCaptionSource.isNativeCaptionActive()) return '';
    return getAdjustedCaptionCue()?.text || '';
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

  const pipeline = createRuntimeTranslationPipeline({
    doc: document, cfg: config,
    dead: () => destroyed, isYt: isYouTubeVideoPage, isMedia: isMediaSubtitlePage, canTx: canTranslateVideo,
    hide: () => activeStudy.shouldHideSubtitles(),
    video: () => observedVideo,
    player: targetPlayer,
    epoch: () => mediaGuard.epoch,
    trackVer: () => pretranslationCacheVersion,
    cues: () => pretranslationCues,
    offset: () => subtitleOffsetMs,
    now: getCurrentVideoTimeMs,
    adj: hasAdjustedTimeline, adjCue: getAdjustedCaptionCue,
    mapCue: translationCue,
    readText: readCurrentCaptionText, syncX: syncXVideoCaptionSource,
    human: timeMs => humanCaptions.at(timeMs),
    tx: getCachedVideoTranslation, tr: videoTranslator, reading,
    coarse: () => coarsePointerQuery?.matches === true,
    clock: () => startCaptionClock(),
    unobs: () => { captionObserver?.disconnect(); captionObserver = undefined; observedContainer = null; },
    ui: () => updatePlayerUiState(),
  });
  const resetTranslationState = (preserveCaptionWait = false, preserveReading = false) => pipeline.reset(preserveCaptionWait, preserveReading);
  const scheduleUpdate = () => pipeline.updateCaption();

  const clearPretranslationState = (clearTrack = false, preserveTranslations = false) => {
    pretranslationController.clear(); trackCacheHydrator.cancel();
    pretranslationTrackAbort?.abort();
    pretranslationTrackAbort = undefined;
    pretranslationTrackRequest = undefined;
    pretranslationCacheVersion += 1;
    if (preserveTranslations) videoTranslator.cancelPending();
    else videoTranslator.clear();
    resetTranslationState();
    if (clearTrack) {
      reading.reset();
      htmlHlsSubtitles.reset();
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

  const primeUpcomingVideoCaptions = () => {
    if (destroyed || !canReadVideo() || !observedVideo || pretranslationCues.length === 0) return;
    if (isXVideoPage() && !ai.isActive() && !xCaptionSource.isNativeCaptionActive()) return;
    const currentMs = observedVideo.currentTime * 1000 - subtitleOffsetMs;
    const activeTrack = translationCues();
    const cues = isMediaSubtitlePage() && ai.isActive() ? filterStabilizedPretranslationCues(activeTrack) : activeTrack;
    if (canTranslateVideo() && cues.length > 0) {
      videoTranslator.primeUpcoming(cues, currentMs,
        getVideoPretranslationWindowMs(config.videoService || config.service), observedVideo.playbackRate, getCachedVideoTranslation);
    }
    if (reading.enabled()) reading.prefetchUpcoming(pretranslationCues, currentMs);
  };

  const abortStaleSeekPrefetches = () => {
    if (destroyed || !observedVideo) return;
    const currentMs = observedVideo.currentTime * 1000 - subtitleOffsetMs;
    const windowMs = getVideoPretranslationWindowMs(config.videoService || config.service);
    videoTranslator.abortPrefetchesNotIn(pretranslationCues.length > 0 ? computeSeekKeepSources(translationCues(), currentMs, windowMs, observedVideo.playbackRate) : []);
  };

  const pretranslationController = new VideoPretranslationController(primeUpcomingVideoCaptions, () => {
    ensurePretranslationTrack();
    scheduleUpdate();
  });
  const schedulePretranslation = (immediate = false) => {
    if (!canReadVideo() || (!canTranslateVideo() && !reading.enabled())) { pretranslationController.clear(); return; }
    if (isMediaSubtitlePage() && ai.isActive()) pretranslationController.scheduleStabilized(pretranslationCues, immediate);
    else pretranslationController.schedule(immediate);
  };

  const setPretranslationTrack = (key: string, entry: {url: string; cues: VideoSubtitleCue[]}) => {
    const changed = key !== pretranslationTrackKey;
    const hadNoCues = pretranslationCues.length === 0;
    if (changed || entry.cues !== pretranslationCues) {
      const params = isYouTubeVideoPage() && new URL(entry.url, loc.href).searchParams;
      asrTrack = key === 'ai:capture' && ai.getMenuState().provider === 'browser' ? buildAsrTranslationTrack(entry.cues, 'whisper')
        : params && params.get('kind') === 'asr' && !params.get('tlang') ? buildAsrTranslationTrack(entry.cues) : undefined;
    }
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
    if (changed || hadNoCues) trackCacheHydrator.hydrate(entry.cues);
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
    xSubtitleCues = mergeSubtitleCuesIncremental(xSubtitleCues, cues, 4000);
    const entry = {url, cues: xSubtitleCues};
    capturedSubtitleTracks.set(xSubtitleTrackKey, entry);
    if (canReadVideo() && !ai.isActive()) {
      ensurePretranslationTrack();
      scheduleUpdate();
    }
  };

  const handleXSubtitleResourceMessage = (event: MessageEvent) => {
    if (event.source !== window || event.origin !== loc.origin || !isXVideoPage()) return;
    const isMediaMessage = (event.data as {type?: unknown} | null)?.type === X_VIDEO_MEDIA_RESOURCES_MESSAGE;
    const mediaSource = `${observedMediaSource} ${(observedVideo as HTMLVideoElement | null)?.poster || ''} ${observedMediaIdentity?.poster || ''} ${observedMediaIdentity?.mediaId || ''}`;
    const data = parseXVideoBridgeMessage(event.data, {
      matchesPage: href => isMediaMessage ? isSameXVideoPage(href, loc.href) : getVideoPageKey(href) === videoPageKey,
      mediaSource,
      videoCount: () => document.querySelectorAll('video').length,
    });
    if (!data) return;
    if (data.kind === 'media') {
      for (const variant of data.variants) hlsAudio.rememberMedia(variant.url, variant.bitrate, variant.tweetId);
      return;
    }
    hlsAudio.remember(data.url, data.responseText, mediaGuard.isReplaying ? 0 : undefined);
    if (data.loadCaptions && !mediaGuard.shouldBlockSidecarCaption(mediaSource, data.url, Boolean(observedVideo))) {
      xSubtitleLoader.load({url: data.url, offsetMs: 0}, data.responseText);
    }
  };

  const ensurePretranslationTrack = () => {
    if (destroyed || !canReadVideo()) return;
    if (isYouTubeVideoPage() && canTranslateVideo()) humanCaptions.sync(document, loc, config.to, config.videoPreferHumanSubtitles);
    const native = isMediaSubtitlePage() ? xCaptionSource.readNativeTrack() : null;
    if (ai.getMenuState().isRestored && (native || xSubtitleCues.length > 0)) ai.stopFull();
    if (isMediaSubtitlePage() && ai.isActive()) {
      setPretranslationTrack('ai:capture', {url: 'ai:capture', cues: ai.getCues()});
      return;
    }
    if (isXVideoPage() && !xCaptionSource.isNativeCaptionActive()) return;
    if (native) {
      setPretranslationTrack(`x:native:${native.languageCode}`, {url: 'x:native', cues: native.cues});
      return;
    }
    const captured = getPreferredCapturedTrack();
    if (captured) { setPretranslationTrack(captured[0], captured[1]); return; }
    if (isMediaSubtitlePage()) { htmlHlsSubtitles.sync(observedVideo, config.videoSourceLanguage); return; }
    const url = resolveYoutubeTimedTextUrl(document, loc, config.from, youtubeTrackStore);
    if (!url) return;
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
        const entry = {url, cues};
        capturedSubtitleTracks.set(key, entry);
        setPretranslationTrack(key, entry);
        pretranslationTrackBackoff.reset();
        scheduleUpdate();
      } catch (error) {
        if (!controller.signal.aborted && requestVersion === pretranslationCacheVersion) pretranslationTrackBackoff.recordFailure(error);
      } finally {
        if (pretranslationTrackAbort === controller) pretranslationTrackAbort = undefined;
      }
    })();
    pretranslationTrackRequest = request;
    void request.then(
      () => { if (pretranslationTrackRequest === request) pretranslationTrackRequest = undefined; },
      () => { if (pretranslationTrackRequest === request) pretranslationTrackRequest = undefined; },
    );
  };

  const persistVideoConfig = (patch: VideoConfigPatch) => {
    void requestConfigPatch(patch, sendRuntimeMessage).catch((error) => {
      console.warn('[FluentRead] 视频字幕设置保存失败', error);
    });
  };
  const updatePlayerUiState = () => { playerBinding?.sync(); menuControls?.renderPlayerUiState(); };

  const ai = createVideoRuntimeAiController({
    cfg: config,
    dead: () => destroyed,
    isMedia: isMediaSubtitlePage, isX: isXVideoPage, isHtml: isHtmlMediaPage, canRead: canReadVideo,
    video: () => observedVideo,
    id: () => observedMediaIdentity,
    href: () => loc.href,
    pageKey: () => videoPageKey,
    guard: mediaGuard,
    hasTracks: () => xCaptionSource.hasNativeTracks(),
    hasCue: () => Boolean(xCaptionSource.readNativeTrack()),
    hasSidecar: () => xSubtitleCues.length > 0,
    replay: replayXVideoBridge,
    resolveX: (video, signal, source) => (replayXVideoBridge(), hlsAudio.resolveDescriptor(video, signal, source)),
    readX: (video, signal, source) => hlsAudio.read(video, signal, source),
    localAi: () => browserCapabilities.extensionDom,
    worklet: () => browser.runtime.getURL('/videoPcmWorklet.js'),
    msgTarget: () => import.meta.env.BROWSER === 'userscript' ? null : browser.runtime.onMessage,
    watch: import.meta.env.BROWSER === 'userscript' ? () => () => undefined : undefined,
    persist: persistVideoConfig,
    resetTrack: () => {
      pretranslationCacheVersion += 1;
      videoTranslator.clear();
      resetTranslationState();
      setPretranslationTrack('ai:capture', {url: 'ai:capture', cues: []});
    },
    publish: (cues, language) => {
      learning.updateCues(cues, language);
      setPretranslationTrack('ai:capture', {url: 'ai:capture', cues});
      syncXVideoCaptionSource();
      scheduleUpdate();
      schedulePretranslation(true);
      updatePlayerUiState();
    },
    onChange: () => { syncXVideoCaptionSource(); scheduleUpdate(); updatePlayerUiState(); },
    onUi: updatePlayerUiState,
  });

  const syncVideoElement = (confirmMissing = false) => {
    const nextVideo = playerLocator.sync()?.video || null;
    if (!nextVideo && observedVideo && (observedVideo.isConnected || !confirmMissing)) {
      if (observedVideo.isConnected) { if (mediaMissingTimer) clearTimeout(mediaMissingTimer); mediaMissingTimer = undefined; return; }
      mediaMissingTimer ??= setTimeout(() => { mediaMissingTimer = undefined; syncVideoElement(true); }, 1500);
      return;
    }
    if (mediaMissingTimer) clearTimeout(mediaMissingTimer);
    mediaMissingTimer = undefined;
    const nextSource = nextVideo?.currentSrc || nextVideo?.src || '';
    const nextIdentity = getVideoTranscriptionCacheRequest(nextVideo, ai.getMenuState().model, ai.getActiveLanguage(), loc.href)?.source || null;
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
    if (sameMedia && identityChanged && !ai.isActive()) ai.invalidateCache();
    xCaptionSource.restoreTracks();
    stopCaptionClock();
    pretranslationController.observe(null);
    observedVideo = nextVideo || null;
    observedMediaSource = nextSource;
    observedMediaIdentity = nextObservedIdentity;
    observedStableMediaKey = nextObservedKey;
    if (sameMedia && identityChanged) {
      ai.updateMediaIdentity();
      ai.persistCompletedIfReady();
    }
    if (previousVideo && isMediaSubtitlePage() && !sameMedia) {
      hlsAudio.noteMediaSwitch(previousIdentity, previousSource);
      ai.clearForMediaSwitch(); xSubtitleLoader.reset();
      xSubtitleCues = []; capturedSubtitleTracks.clear();
      ai.stopFull(); clearPretranslationState(true); removeTranslationOverlay();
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
    if (isMediaSubtitlePage() && (!sameMedia || identityChanged)) void ai.restoreCached();
  };

  const ensureNativeCaptions = () => {
    if (!isYouTubeVideoPage()) return;
    const nativeButton = document.querySelector<HTMLButtonElement>('.ytp-subtitles-button');
    if (nativeButton && nativeButton.getAttribute('aria-pressed') !== 'true') nativeButton.click();
  };

  const handleTimedTextMessage = (event: MessageEvent) => {
    if (event.source !== window || event.origin !== loc.origin) return;
    const outcome = consumeYoutubeBridgeMessage(event.data, loc.href, youtubeTrackStore, url => humanCaptions.ownsUrl(url));
    if (!outcome) return;
    if (outcome.potChanged) pretranslationTrackBackoff.reset();
    if (outcome.kind === 'original') {
      const key = getTimedTextCacheKey(outcome.entry.url);
      capturedSubtitleTracks.set(key, outcome.entry);
      if (canReadVideo()) { setPretranslationTrack(key, outcome.entry); scheduleUpdate(); }
    } else if (outcome.refreshOriginal && canReadVideo()) { ensurePretranslationTrack(); if (outcome.kind === 'player') scheduleUpdate(); }
  };

  const downloads = createVideoSubtitleDownloads({
    config, document, location: loc, request: (input, init) => fetch(input, init), isX: isMediaSubtitlePage, isDisposed: () => destroyed,
    isAiActive: () => ai.isActive(),
    isAiComplete: () => ai.getPhase() === 'ready' || (!ai.isActive() && ai.getCues().length === 0),
    nativeX: () => xCaptionSource.readNativeTrack(), aiCues: () => ai.getCues(),
    captured: () => Array.from(capturedSubtitleTracks.values()).reverse(),
    human: {ready: async () => {
      if (isYouTubeVideoPage()) humanCaptions.sync(document, loc, config.to, config.videoPreferHumanSubtitles);
      await humanCaptions.ready();
    }, at: time => humanCaptions.at(time)},
    translate: source => videoTranslator.request(source), peek: source => pretranslationConfigKey === readConfigFingerprint(config) ? videoTranslator.peek(source) : undefined,
    translateBatch: (sources, signal) => translateVideoSubtitlesBatchWithMemory(sources, signal, vidSrcLang(), videoMemoryPorts(), {prefetch: false}), batchSize: getVideoSubtitleBatchSize(),
    cancelTranslations: () => videoTranslator.cancelPending(),
    contextKey: () => `${getVideoPageKey()}:${mediaGuard.epoch}`,
    confirm: (menu, preview, bilingual, signal) => confirmVideoSubtitleExport(menu, preview, bilingual, signal, videoUi), ui: videoUi, status: setVideoMenuDownloadStatus, save: (srt, language, cues) => {
      const value = menuControls.getMenuElement()?.querySelector<HTMLSelectElement>('[data-subtitle-format]')?.value;
      downloadSubtitleSrt(srt, language + (ai.getProgress().captureMode === 'playback' ? '-partial' : ''), cues, value === 'vtt' || value === 'md' ? value : 'srt');
    }, refreshButtons: updatePlayerUiState,
    remember: entry => { const key = getTimedTextCacheKey(entry.url); capturedSubtitleTracks.set(key, entry);
      if (canReadVideo()) setPretranslationTrack(key, entry); },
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
    isMediaSubtitlePage, canReadVideo, canTranslateVideo,
    getObservedVideo: () => observedVideo,
    getPlayerTarget: getTarget,
    getPlayerBinding: () => playerBinding ?? null,
    getSubtitleOffsetMs: () => subtitleOffsetMs,
    getPretranslationCues: () => pretranslationCues,
    getPretranslationTrackKey: () => pretranslationTrackKey,
    getProgressiveCueText: () => pipeline.getProgressiveCue()?.text || '',
    readCurrentCaptionText, videoTranslator, reading, downloads,
    aiModelSetup: ai.modelSetup,
    aiModelMenu: ai.modelMenu,
    getAiState: () => ai.getMenuState(),
    persistVideoConfig, ensureNativeCaptions, ensurePretranslationTrack,
    restoreCachedAiSubtitles: () => ai.restoreCached(),
    stopFullAiSubtitleGeneration: () => ai.stopFull(),
    openSentenceLearning, closeSentenceLearning, resetTranslationState,
    scheduleUpdate, schedulePretranslation: () => schedulePretranslation(),
    syncPretranslationConfig: () => syncPretranslationConfig(),
    scheduleXNativeCaptionSync, updatePlayerUiState,
  });
  const closeMenu = () => menuControls.closeMenu();
  const handleDocumentClick = (event: MouseEvent) => menuControls.handleDocumentClick(event);
  const handleDocumentKeydown = (event: KeyboardEvent) => menuControls.handleDocumentKeydown(event);
  const unregisterActiveModeController = registerActiveVideoSubtitleModeController(menuControls.createActiveModeController());

  let clockAdjustedCueKey = '';
  const captionClock = createVideoCaptionClock({
    getVideo: () => observedVideo,
    isActive: () => !destroyed && document.visibilityState !== 'hidden' && canReadVideo()
      && (isMediaSubtitlePage() || hasAdjustedTimeline() || Boolean(pipeline.getProgressiveCue())),
    onTick: (video) => {
      if (hasAdjustedTimeline()) {
        const cue = getAdjustedCaptionCue();
        const key = cue ? getProgressiveCueKey(cue) : '';
        if (key !== clockAdjustedCueKey) { clockAdjustedCueKey = key; pipeline.updateCaption(); }
      } else if (isMediaSubtitlePage()) {
        xCaptionSource.sync(pipeline.updateCaption);
      } else {
        const progressiveCue = pipeline.getProgressiveCue();
        if (progressiveCue && (video.currentTime * 1000 < progressiveCue.startMs
          || video.currentTime * 1000 >= progressiveCue.startMs + progressiveCue.durationMs)) {
          pipeline.updateCaption();
        }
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
    if (event.type === 'seeking' || event.type === 'seeked') abortStaleSeekPrefetches();
    if (['loadedmetadata', 'seeked', 'play', 'ratechange'].includes(event.type)) ensurePretranslationTrack();
    schedulePretranslation(['loadedmetadata', 'seeked', 'play', 'ratechange'].includes(event.type));
    if (document.visibilityState === 'hidden' && isElementInPictureInPicture(document, observedVideo)) nativeFullscreen.sync();
    pipeline.updateCaption(syncedX || undefined);
  };

  const stopUiSyncTimer = () => { if (uiSyncTimer !== undefined) window.clearInterval(uiSyncTimer); uiSyncTimer = undefined; };
  const startUiSyncTimer = () => { if (!destroyed && config.on && isSupportedVideoPage() && document.visibilityState !== 'hidden' && uiSyncTimer === undefined) uiSyncTimer = window.setInterval(syncPlayerUi, 1000); };
  const handleVideoVisibilityChange = () => {
    if (document.visibilityState === 'hidden') { stopCaptionClock(); stopUiSyncTimer(); return; }
    startUiSyncTimer(); syncPlayerUi(); scheduleSubtitleLayout();
  };
  const handlePageShow = () => { startUiSyncTimer(); syncPlayerUi(); scheduleSubtitleLayout(); };
  const handlePageHide = (event: PageTransitionEvent) => { if (event.persisted) { stopCaptionClock(); stopUiSyncTimer(); } else dispose(); };

  const observeCaptionContainer = () => {
    if (!canReadVideo()) {
      captionObserver?.disconnect(); captionObserver = undefined; observedContainer = null;
      const container = findCaptionContainer();
      if (container) applyVideoDisplayState(container);
      return;
    }
    const container = findCaptionContainer();
    if (!container) {
      captionObserver?.disconnect(); captionObserver = undefined; observedContainer = null; resetTranslationState();
      return;
    }
    if (container === observedContainer && container.isConnected) { applyVideoDisplayState(container); return; }

    captionObserver?.disconnect();
    observedContainer = container;
    container.classList.add('notranslate');
    applyVideoDisplayState(container);
    if (container.id !== VIDEO_AI_CAPTION_CONTAINER_ID) {
      captionObserver = new MutationObserver(records => { if (records.some(r => !isOwnedPlatformMutationNode(r.target))) scheduleUpdate(); });
      captionObserver.observe(container, {childList: true, subtree: true, characterData: true});
    }
    scheduleUpdate();
  };

  const syncPretranslationConfig = () => {
    const nextPretranslationConfigKey = readConfigFingerprint(config);
    if (nextPretranslationConfigKey === pretranslationConfigKey) return;
    pretranslationConfigKey = nextPretranslationConfigKey;
    closeSentenceLearning();
    humanCaptions.clear();
    downloads.cancel();
    clearPretranslationState(false);
    trackCacheHydrator.hydrate(pretranslationCues);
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
      xSubtitleLoader.reset(); hlsAudio.reset(); xSubtitleCues = []; ai.clearForMediaSwitch();
      ai.stopFull(); clearPretranslationState(true); resetTranslationState();
    }
    videoPageKey = nextVideoPageKey;
    syncNativeCaptionVisibility();
    if (!vidOn()) closeSentenceLearning();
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
    const learningTarget = getTarget();
    if (learning.isOpen() && (learningTarget ? !learning.syncPlayer(learningTarget.player, learningTarget.video) : !learning.isConnected())) closeSentenceLearning();
    restoreSavedVideoPosition();
    startCaptionClock(); startUiSyncTimer();
    const layoutTarget = config.videoTranslationEnabled && config.videoSubtitleVisible !== false ? getTarget() : null;
    observeSubtitleLayout(layoutTarget?.player || null, layoutTarget?.video || null);
    ensurePretranslationTrack();
    const syncedX = isMediaSubtitlePage() ? syncXVideoCaptionSource() : null;
    observeCaptionContainer();
    updatePlayerUiState();
    pipeline.updateCaption(syncedX || undefined);
    schedulePretranslation();
    syncTranslationOverlayPosition(observedContainer);
  };

  playerBinding = createVideoPlayerBinding({
    locator: playerLocator,
    getState: () => ({enabled: !destroyed && vidOn() && isSupportedVideoPage(),
      progress: ai.isActive() && ai.getPhase() !== 'ready' ? ai.getProgress().progress : null}),
    createButton: () => menuControls.createPlayerButton(),
    createMenu: target => menuControls.createPlayerMenu(target.player),
  });
  const unsubscribePlayer = playerLocator.subscribe(() => syncPlayerUi());
  const unsubscribeFullscreen = onFullscreenChange(document, scheduleSubtitleLayout);
  const toggleListeners = (on: boolean) => {
    const op = on ? 'addEventListener' : 'removeEventListener';
    document[op]('click', handleDocumentClick as EventListener, true);
    window[op]('keydown', handleDocumentKeydown as EventListener, true);
    document[op]('visibilitychange', handleVideoVisibilityChange);
    for (const type of ['resize', 'orientationchange'] as const) {
      window[op](type, scheduleSubtitleLayout);
    }
    window[op]('pageshow', handlePageShow);
    window[op]('pagehide', handlePageHide as EventListener);
    for (const type of ['resize', 'scroll'] as const) window.visualViewport?.[op](type, scheduleSubtitleLayout);
    for (const type of videoTimelineEventNames) document[op](type, handleVideoTimelineEvent, true);
    window[op]('message', handleTimedTextMessage as EventListener);
    window[op]('message', handleXSubtitleResourceMessage as EventListener);
  };
  toggleListeners(true);
  if (isYouTubeVideoPage()) document.dispatchEvent(new CustomEvent(YOUTUBE_BRIDGE_REPLAY_EVENT));
  syncPlayerUi();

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
    if (!subtitlesEnabled) ai.invalidateCache();
    const languageChanged = nextConfig.videoSourceLanguage !== ai.getActiveLanguage();
    if (languageChanged) {
      xSubtitleLoader.reset();
      xSubtitleCues = [];
      capturedSubtitleTracks.clear();
      clearPretranslationState(true);
    }
    ai.handleConfigChange(nextConfig, languageChanged, isMediaSubtitlePage());
    readConfigFingerprint.invalidate();
    syncPretranslationConfig();
    const displayMode = normalizeVideoSubtitleDisplayMode(nextConfig.videoSubtitleDisplayMode);
    if (!nextConfig.on || !nextConfig.videoTranslationEnabled || nextConfig.videoSubtitleVisible === false) {
      if (!nextConfig.on || !nextConfig.videoTranslationEnabled) {
        humanCaptions.clear(); downloads.cancel(); ai.handleDisabled();
      }
      clearPretranslationState(false, true);
      syncPlayerUi(); karaoke.sync();
      return;
    }
    if (canReadVideo() && displayMode === 'original-only') {
      pretranslationController.clear();
      videoTranslator.cancelPending();
      syncPlayerUi(); karaoke.sync();
      if (newlyEnabled && isMediaSubtitlePage()) void ai.restoreCached();
      return;
    }
    syncPlayerUi(); karaoke.sync();
    if (newlyEnabled && isMediaSubtitlePage()) void ai.restoreCached();
  });

  const dispose = () => {
    if (destroyed) return;
    destroyed = true; unregisterActiveModeController(); clearVideoSubtitleModeNotice(); disposeStudyEnhancements();
    reading.destroy(); learning.destroy(); learningPlacement.dispose();
    karaoke.destroy(); nativeCaptionVisibility.destroy();
    humanCaptions.clear(); youtubeTrackStore.clear(); downloads.destroy(); nativeFullscreen.destroy();
    ai.destroy(); unsubscribePlayer();
    const activeMenu = menuControls.getMenuElement();
    if (activeMenu) setVideoMenuDownloadStatus(activeMenu, '');
    playerBinding?.destroy(); playerLocator.destroy(); htmlMediaHost?.destroy();
    xSubtitleLoader.reset(); hlsAudio.reset(); mediaGuard.reset();
    pretranslationController.destroy(); videoTranslator.clear(); pipeline.destroy();
    if (mediaMissingTimer) clearTimeout(mediaMissingTimer);
    if (xNativeCaptionSyncTimer !== undefined) clearTimeout(xNativeCaptionSyncTimer);
    clearPretranslationState(true); stopCaptionClock();
    xCaptionSource.restoreTracks(); observedVideo = null; stopUiSyncTimer();
    captionObserver?.disconnect(); captionObserver = undefined; observedContainer = null;
    subtitleLayout.destroy(); unsubscribeConfig(); unsubscribePersonalCorrections(); unsubscribeCacheCleared(); unsubscribeFullscreen();
    toggleListeners(false);
    document.getElementById(VIDEO_AI_CAPTION_CONTAINER_ID)?.remove(); closeMenu();
    document.querySelectorAll(`#${VIDEO_TRANSLATION_BUTTON_ID}, #${VIDEO_TRANSLATION_MENU_ID}`).forEach((node) => node.remove());
    removeTranslationOverlay();
    document.querySelectorAll(VIDEO_CAPTION_CONTAINER_SELECTOR).forEach((node) => {
      node.classList.remove('notranslate', VIDEO_DISPLAY_TRANSLATION_ONLY_CLASS, VIDEO_DISPLAY_ORIGINAL_ONLY_CLASS, VIDEO_DISPLAY_HIDDEN_CLASS, VIDEO_NORMALIZED_CAPTION_CLASS);
      node.removeAttribute('data-fluent-read-video-display-mode');
    });
    style.remove();
  };
  return dispose;
}
