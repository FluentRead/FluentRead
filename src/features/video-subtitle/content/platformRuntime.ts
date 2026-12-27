/**
 * @file src/features/video-subtitle/content/platformRuntime.ts
 * 文件职责：在会议、B 站（普通/分 P/番剧）、Udemy、edX、Coursera、Disney+、Netflix、Prime Video、TED 与 Vimeo 网页中编排隔离的双语字幕生命周期，复用现有视频配置及翻译缓存。
 * 主要内容：组合 platformCaptionLifecycle（作用域化 DOM 观察器与帧调度）、platformMediaDiscovery（视频/轨道选择与会议自动开启）、platformCaptionOverlay（Shadow DOM 浮层、自适应字号与读音同步）及 platformControlMenu（课程/流媒体控制栏菜单），统一处理 SPA 路由、BFCache、全屏、视口变化与销毁释放。
 * 模块边界：只通过注入端口读取配置、翻译和保存设置；自身不直接构建浮层或菜单 DOM，仅协调状态机、预取与外部事件。
 */
import type {Config} from '@/src/core/config/model';
import {translate} from '@/src/core/i18n';
import {onFullscreenChange} from '@/src/platform/dom/fullscreen';
import {getSafeVisualViewportRect, observeVisualViewport, type VisualViewportRect} from '@/src/platform/dom/visualViewport';
import {selectVideoSubtitleCueAtOffset, getVideoTranslationConfigFingerprint, normalizeVideoCaptionText} from './subtitleLogic';
import {VIDEO_COURSE_PLATFORMS, type VideoCoursePlatform} from '@/src/core/config/videoCourse';
import {CourseCaptionSource, type CourseCaptionSourcePorts} from './courseCaptionSource';
import {getCourseCaptionRequest, hasBilibiliCaptionHint} from './courseCaptionData';
import {getBilibiliCapturedSubtitles, requestBilibiliCaptionManifest, requestBilibiliCapturedSubtitles} from './bilibiliCaptionBridge';
import {computeSeekKeepSources} from './captionClock';
import {
    createPlatformCaptionObserver,
    createPlatformCaptionOwnership,
    createPlatformCaptionScheduler,
    trackTextAt,
} from './platformCaptionLifecycle';
import {getCaptionPlatform, isMeetingCaptionPlatform, PLATFORM_CAPTION_SELECTORS} from './platforms';
import {findPlatformPlayerRoot, hasStreamingControlBar, readPlatformTranscriptCue} from './platformProfiles';
import {createMeetingAutoCaptionOwner, findPlatformNativeCaptionNodes, resolvePlatformTracks, selectPlatformVideo} from './platformMediaDiscovery';
import {createPlatformCaptionOverlay} from './platformCaptionOverlay';
import {createPlatformControlMenu} from './platformControlMenu';
import {VideoReadingAnnotationSession} from './readingAnnotationSession';
import {annotateVideoReading, annotateVideoReadingBatch} from './readingAnnotationClient';
import {normalizeVideoSubtitleDisplayMode} from './ui';
import {getVideoPretranslationWindowMs} from './serviceProfile';
import {createCourseSubtitleTools} from './courseSubtitleTools';
import type {SubtitleExportFormat} from './subtitleExport';
import type {VideoSubtitleCue} from './youtubeSubtitleData';
import type {BilibiliAiSource} from './bilibiliAiSource';
import {normalizeVideoSubtitleModeHotkeyAction, resolveNextVideoSubtitleMenuMode, videoSubtitleModeHotkeyDisplayName} from '@/src/core/config/videoSubtitleShortcut';
import {clearVideoSubtitleModeNotice, handleVideoSubtitleModeShortcutKeydown, notifyVideoSubtitleModeSwitch, type VideoSubtitleModeShortcutPorts} from './modeShortcut';
import {registerActiveVideoSubtitleModeController} from './activeModeController';
import {createVideoSubtitleTranslator, subscribeVideoReadingMemoryChanges} from './readingMemory';
import {filterStabilizedPretranslationCues} from './pretranslationController';
import type {VideoTranslateContextOptions} from '@/src/services/translation/client';

interface PlatformCaptionPorts {
    document: Document;
    window: Window;
    config: Config;
    subscribe(listener: (config: Config) => void): () => void;
    translate(text: string, signal: AbortSignal, sourceLanguage?: string, contextOptions?: VideoTranslateContextOptions): Promise<string>;
    translateBatch?(texts: string[], signal: AbortSignal, sourceLanguage?: string, contextOptions?: VideoTranslateContextOptions): Promise<string[]>;
    patch(patch: Partial<Config>): void;
    label(text: string): string;
    download?(srt: string, language: string, cues?: readonly VideoSubtitleCue[], format?: SubtitleExportFormat): void;
    createBilibiliAi?(getVideo: () => HTMLVideoElement | null, changed: () => void): BilibiliAiSource;
    iconUrl?: string;
    learningStyleUrl?: string;
    openSettings?(): void;
    captionSource?: Partial<Omit<CourseCaptionSourcePorts, 'base' | 'changed'>>;
}

/** 生命周期完全属于当前内容 feature；配置停用时取消请求并恢复本功能修改的原生显示。 */
export function mountPlatformCaptions(ports: PlatformCaptionPorts): () => void {
    const {document, window, config, label, patch, download, captionSource} = ports;
    const platform = getCaptionPlatform(window.location);
    if (!platform) return () => undefined;
    const meeting = isMeetingCaptionPlatform(platform);
    const autoCourse = VIDEO_COURSE_PLATFORMS.includes(platform as VideoCoursePlatform) ? platform as VideoCoursePlatform : null;
    const coursera = import.meta.env.BROWSER !== 'userscript' && platform === 'coursera';
    const course = coursera ? 'coursera' : autoCourse;
    const timeline = new CourseCaptionSource({
        base: () => new URL(window.location.href),
        fetch: captionSource?.fetch || ((input, init) => fetch(input, init)),
        manifest: captionSource?.manifest || ((part, signal) => requestBilibiliCaptionManifest(window, part, signal)),
        resources: captionSource?.resources || (() => window.performance.getEntriesByType('resource').map(entry => entry.name)),
        capturedSubtitles: captionSource?.capturedSubtitles || (captionSource?.manifest ? undefined : (cid, signal, refresh) => refresh ? requestBilibiliCapturedSubtitles(window, cid, signal) : getBilibiliCapturedSubtitles(window, cid)),
        changed: () => schedule(),
    });
    const ai = course === 'bilibili' ? ports.createBilibiliAi?.(() => video, () => schedule()) || null : null;
    let usingAiCues = false;
    const activeCues = () => timeline.status === 'ready' ? timeline.cues : ai?.cues || [];
    const completeTimeline = () => timeline.status === 'ready' || ai?.status === 'ready';
    const {translate: translateWithMemory, cache} = createVideoSubtitleTranslator({
        getHref: () => window.location.href, getTargetLanguage: () => config.to, getCues: activeCues,
        getSourceLanguageFallback: () => (usingAiCues ? config.videoSourceLanguage : timeline.language) || config.from || 'auto',
        getSourceLanguage: () => (usingAiCues ? config.videoSourceLanguage : undefined),
        config, translate: ports.translate, translateBatch: ports.translateBatch,
    });
    const readings = new VideoReadingAnnotationSession(annotateVideoReading, {batchAnnotate: annotateVideoReadingBatch});
    const {restoreTrackMode, restoreCaptions, setTrackMode, hideNodes, pruneDisconnected} = createPlatformCaptionOwnership();
    const meetingAutoCaption = createMeetingAutoCaptionOwner(document, window, platform);
    let generation = 0;
    let disposed = false;
    let signature = '';
    let cachedHref = '';
    let cachedUrl: URL | null = null;
    const readCurrentUrl = (): URL => {
        const href = window.location.href;
        if (!cachedUrl || cachedHref !== href) {
            cachedHref = href;
            cachedUrl = new URL(href);
        }
        return cachedUrl;
    };
    const routeHref = () => {
        const url = readCurrentUrl();
        if (!course || !url.hash) return url.href;
        const withoutHash = new URL(url.href);
        withoutHash.hash = '';
        return withoutHash.href;
    };
    let route = routeHref();
    let video: HTMLVideoElement | null = null;
    let sourceTrack: TextTrack | null = null;
    let targetTrack: TextTrack | null = null;
    let mediaKey = '';
    let mediaEpoch = 0;
    let fingerprint = getVideoTranslationConfigFingerprint(config);
    let pendingTimer: ReturnType<typeof setTimeout> | undefined;
    let lastPlayedVideo: HTMLVideoElement | null = null;
    let manualEnabled: boolean | null = null;
    let courseIdentity = '';
    let lastAiKey = '';
    let syncEpoch = 0;
    let keydownBound = false;
    let safeViewport: VisualViewportRect | null = null;
    let lastClockCueKey: string | null = null;
    let lastClockSyncAt = 0;
    let boundVideo: HTMLVideoElement | null = null;
    const boundTracks = new Set<TextTrack>();
    let scrollFrame: number | undefined;
    const readSafeViewport = (): VisualViewportRect => {
        if (!safeViewport) safeViewport = getSafeVisualViewportRect(window);
        return safeViewport;
    };
    const platformFeatureEnabled = () => config.on && config.videoTranslationEnabled
        && (platform !== 'bilibili' || config.videoBilibiliEnabled === true);
    const captionsEnabled = () => platformFeatureEnabled() && config.videoSubtitleVisible !== false
        && (!course || (manualEnabled ?? (autoCourse ? config.videoCourseAutoStart[autoCourse] : false)));
    const streamingControls = hasStreamingControlBar(platform);
    const hasControlBar = Boolean(course || streamingControls);
    const playerRoot = () => findPlatformPlayerRoot(video, platform);
    const nativeNodes = () => findPlatformNativeCaptionNodes(document, platform, meeting, course, video, playerRoot());
    const selectVideo = () => selectPlatformVideo(document, course, lastPlayedVideo);

    const courseTools = import.meta.env.BROWSER !== 'userscript' && course && download ? createCourseSubtitleTools({
        platform: course, document, location: window.location, config, subscribe: ports.subscribe, learningStyleUrl: ports.learningStyleUrl,
        readingSession: readings,
        readTarget: () => { const player = playerRoot(); return player && video ? {player, video} : null; },
        isEnabled: captionsEnabled,
        readCompleteTrack: () => {
            if (!video || mediaKey !== `${routeHref()}:${video.currentSrc || video.getAttribute('src') || ''}` ||
                !completeTimeline()) return null;
            return {
                cues: activeCues(), languageCode: usingAiCues ? 'ai' : timeline.language || 'original',
                sourceLanguage: (usingAiCues ? config.videoSourceLanguage : timeline.language) || config.from,
            };
        },
        readIdentity: () => `${mediaEpoch}:${courseIdentity}:${timeline.language}:${usingAiCues}:${fingerprint}`,
        translate: (text, signal, language) => translateWithMemory(text, signal, language),
        peek: source => cache.peek(source),
        save: download, updateMenu: () => controlMenu.sync(),
    }) : undefined;

    const controlMenu = createPlatformControlMenu({
        doc: document, win: window, cfg: config, platform, course, autoCourse, hasBar: hasControlBar, ai, tools: courseTools,
        label, patch, download, settings: ports.openSettings,
        viewport: readSafeViewport, player: playerRoot, video: () => video, enabled: platformFeatureEnabled, active: captionsEnabled,
        status: () => timeline.status, lang: () => timeline.language, cues: activeCues,
        hasCues: () => activeCues().length > 0 || Boolean(sourceTrack?.cues?.length) || nativeNodes().some(node => node.textContent?.trim()),
        complete: completeTimeline, txFailed: () => overlay.isRetryVisible(), epoch: () => syncEpoch,
        setManual: value => { manualEnabled = value; },
        sync: () => sync(),
        retrySrc: () => { ai?.stop(); timeline.retry(); sync(); },
        retryTx: () => { cache.retryFailures(); signature = ''; sync(); },
    });

    const overlay = createPlatformCaptionOverlay({
        doc: document, cfg: config, course, label, patch,
        hideTools: () => Boolean(course || controlMenu.hasHost()),
        viewport: readSafeViewport, readings, dead: () => disposed,
        onRetry: () => { cache.retryFailures(); signature = ''; schedule(); },
    });

    const clear = (preservePrefetches = false) => {
        generation += 1;
        signature = '';
        if (!preservePrefetches) cache.cancelPending();
        overlay.clear();
    };

    const getPretranslationWindowMs = () => getVideoPretranslationWindowMs(
        config.videoService || config.service,
        config.customOpenAIProviders,
        config.compositeTranslationProviders,
    );
    const abortSeekPrefetches = () => {
        if (!video) return;
        const cues = activeCues();
        const currentMs = video.currentTime * 1000 - config.videoSubtitleOffsetMs;
        cache.abortPrefetchesNotIn(cues.length > 0 ? computeSeekKeepSources(cues, currentMs, getPretranslationWindowMs(), video.playbackRate) : []);
    };
    const resetClockThrottle = () => { lastClockCueKey = null; lastClockSyncAt = 0; };
    const onVideoSeeking = () => { abortSeekPrefetches(); schedule(); };
    const onVideoSeeked = () => { resetClockThrottle(); abortSeekPrefetches(); sync(); };
    const onVideoMediaEvent = () => { resetClockThrottle(); sync(); };
    const videoEvents = () => [
        ['seeked', onVideoSeeked], ['timeupdate', onVideoMediaEvent], ['ratechange', onVideoMediaEvent],
        ['seeking', onVideoSeeking], ['play', played], ['pause', paused], ['ended', paused],
    ] as const;
    const unbindVideoEvents = () => {
        if (!boundVideo) return;
        for (const [type, handler] of videoEvents()) boundVideo.removeEventListener(type, handler);
        boundVideo = null;
    };
    const bindVideoEvents = (next: HTMLVideoElement | null) => {
        if (boundVideo === next) return;
        unbindVideoEvents();
        if (!next) return;
        boundVideo = next;
        for (const [type, handler] of videoEvents()) boundVideo.addEventListener(type, handler);
    };
    const onTrackCueChange = () => sync();
    const unbindTrackEvents = () => {
        for (const track of boundTracks) track.removeEventListener?.('cuechange', onTrackCueChange);
        boundTracks.clear();
    };
    const syncTrackEventBindings = () => {
        const desired = new Set<TextTrack>();
        if (sourceTrack) desired.add(sourceTrack);
        if (targetTrack) desired.add(targetTrack);
        for (const track of [...boundTracks]) {
            if (!desired.has(track)) {
                track.removeEventListener?.('cuechange', onTrackCueChange);
                boundTracks.delete(track);
            }
        }
        for (const track of desired) {
            if (!boundTracks.has(track)) {
                track.addEventListener?.('cuechange', onTrackCueChange);
                boundTracks.add(track);
            }
        }
    };
    const primeUpcomingCues = (cues: readonly VideoSubtitleCue[], time: number) => {
        const stableCues = filterStabilizedPretranslationCues(cues);
        if (!stableCues.length || !video || video.paused || config.videoSubtitleDisplayMode === 'original-only') return;
        cache.primeUpcoming(stableCues, time * 1000, getPretranslationWindowMs(), video.playbackRate, (text, prefetch) => cache.request(text, prefetch));
    };

    const syncTracks = () => {
        if (!video) return;
        const resolved = resolvePlatformTracks(
            video, sourceTrack, targetTrack, config.to,
            config.videoPreferHumanSubtitles, config.videoSubtitleDisplayMode,
        );
        if (resolved.sourceTrack !== sourceTrack) {
            restoreCaptions(); clear(); sourceTrack = resolved.sourceTrack; targetTrack = resolved.targetTrack;
        } else if (resolved.targetTrack !== targetTrack) {
            if (targetTrack && targetTrack !== sourceTrack) restoreTrackMode(targetTrack);
            targetTrack = resolved.targetTrack;
        }
        syncTrackEventBindings();
        // hidden 会让浏览器加载字幕但不重复绘制；退出或关闭时恢复此前模式，绝不擅自启用已关闭的轨道。
        if (sourceTrack) setTrackMode(sourceTrack, 'hidden');
        if (targetTrack) setTrackMode(targetTrack, 'hidden');
    };

    const shortcutPorts: VideoSubtitleModeShortcutPorts = {
        document,
        config,
        isActive: () => !disposed && getCaptionPlatform(window.location) === platform
            && platformFeatureEnabled() && (meeting || Boolean(video || selectVideo())),
        isVisible: captionsEnabled,
        applyMode: (nextMode) => {
            const epoch = syncEpoch;
            if (course) {
                manualEnabled = nextMode !== 'off';
                if (manualEnabled) patch({videoSubtitleVisible: true, videoSubtitleDisplayMode: nextMode as Config['videoSubtitleDisplayMode']});
            } else if (nextMode === 'off') patch({videoSubtitleVisible: false});
            else patch({videoSubtitleVisible: true, videoSubtitleDisplayMode: nextMode});
            if (syncEpoch === epoch) sync();
        },
        notify: (nextMode) => {
            if (typeof globalThis.document === 'undefined' || globalThis.document !== document) return;
            notifyVideoSubtitleModeSwitch(
                nextMode,
                (key, params) => translate(key, config.uiLanguage, params),
                config.videoSubtitleModeHotkeyEnabled === true
                    ? videoSubtitleModeHotkeyDisplayName(config.videoSubtitleModeHotkey, config.customVideoSubtitleModeHotkey)
                    : undefined,
            );
        },
    };
    const handlePlatformKeydown = (event: KeyboardEvent) => { handleVideoSubtitleModeShortcutKeydown(event, shortcutPorts); };
    const syncKeydownListener = () => {
        const shouldBind = !disposed && platformFeatureEnabled() && config.videoSubtitleModeHotkeyEnabled === true;
        if (shouldBind && !keydownBound) {
            window.addEventListener('keydown', handlePlatformKeydown, true);
            keydownBound = true;
        } else if (!shouldBind && keydownBound) {
            window.removeEventListener('keydown', handlePlatformKeydown, true);
            keydownBound = false;
        }
    };

    const resetState = (dropVideo: boolean, dropCourse: boolean, removeMenu = false) => {
        clear(); restoreCaptions(); meetingAutoCaption.restore(); unbindVideoEvents(); unbindTrackEvents();
        if (dropVideo) { video = null; sourceTrack = null; targetTrack = null; mediaKey = ''; }
        resetClockThrottle(); captionScheduler.stop(); captionObserver.updateScope([], false);
        if (dropCourse) { timeline.clear(); ai?.sync(''); lastAiKey = ''; }
        if (removeMenu) controlMenu.remove();
    };

    const sync = () => {
        if (disposed) return;
        syncEpoch += 1;
        syncKeydownListener();
        const href = routeHref();
        if (route !== href) {
            route = href; cache.clear(); readings.clear(); meetingAutoCaption.resetRoute();
            resetState(true, true);
            courseIdentity = ''; manualEnabled = null; lastPlayedVideo = null;
        }
        const activePlatform = getCaptionPlatform(window.location) === platform;
        if (!activePlatform || !platformFeatureEnabled()) {
            courseTools?.sync();
            resetState(true, true, true);
            return;
        }
        if (!hasControlBar && config.videoSubtitleVisible === false) {
            resetState(false, false);
            return;
        }
        if (meeting && config.videoMeetingAutoEnabled) meetingAutoCaption.tryEnable();
        else if (!config.videoMeetingAutoEnabled) meetingAutoCaption.restore();
        const selection = meeting ? null : selectVideo();
        const nextVideo = selection?.video || null;
        const nextKey = nextVideo ? `${route}:${nextVideo.currentSrc || nextVideo.getAttribute('src') || ''}` : '';
        if (nextVideo !== video || nextKey !== mediaKey) {
            mediaEpoch++;
            clear(); restoreCaptions(); unbindTrackEvents(); cache.clear(); readings.clear();
            video = nextVideo; mediaKey = nextKey; sourceTrack = null; targetTrack = null; resetClockThrottle();
            timeline.clear(); ai?.sync(''); lastAiKey = ''; courseIdentity = ''; manualEnabled = null;
        }
        bindVideoEvents(video);
        const enabled = captionsEnabled();
        const baseRequest = course && video ? getCourseCaptionRequest(course, readCurrentUrl(), video, config.from, config.to) : null;
        const identity = baseRequest?.key || '';
        if (identity !== courseIdentity) {
            courseIdentity = identity;
            clear(); restoreCaptions(); cache.clear(); readings.clear(); timeline.clear();
        }
        const request = enabled ? baseRequest : null;
        if (enabled) timeline.sync(request, mediaKey);
        else if (timeline.status !== 'ready') timeline.clear();
        if (ai) {
            const aiKey = baseRequest ? `${mediaKey}:${baseRequest.key}:${config.videoLocalModel}:${config.videoSourceLanguage}:${config.videoTranscriptionProvider}:${config.videoNativeAsrBaseUrl}` : '';
            if (!aiKey) {
                if (lastAiKey) ai.sync(''); lastAiKey = '';
            } else if (enabled) {
                lastAiKey = aiKey;
                ai.sync(aiKey, baseRequest!.id);
                if (timeline.status === 'ready' && ai.status !== 'idle') ai.stop();
                else if (!config.videoCourseAutoStart.bilibili) ai.stopAutomatic();
                else if (timeline.status === 'empty') {
                    const captionHint = hasBilibiliCaptionHint(document.querySelector('h1')?.textContent?.trim() || document.title || '');
                    if (captionHint) ai.stopAutomatic();
                    else if (!document.hidden && video && video.readyState > 0 && !video.ended) void ai.start(true);
                }
            } else if (ai.status !== 'ready' || (lastAiKey && aiKey !== lastAiKey)) {
                ai.sync('');
                lastAiKey = '';
            }
        }
        const hasAiCues = timeline.status !== 'ready' && Boolean(ai?.cues.length);
        if (hasAiCues !== usingAiCues) { usingAiCues = hasAiCues; cache.clear(); clear(); }
        courseTools?.sync();
        controlMenu.sync();
        if (!enabled) { captionScheduler.stop(); captionObserver.updateScope([], false); cache.cancelPending(); clear(); restoreCaptions(); meetingAutoCaption.restore(); return; }
        if (!meeting && (!video || video.seeking || video.ended || video.readyState === 0)) {
            if (!video || video.ended) captionScheduler.stop();
            else captionScheduler.start();
            captionObserver.updateScope([], false);
            clear();
            if (!video || video.ended) restoreCaptions();
            return;
        }
        captionScheduler.start();
        syncTracks();
        const nodes = nativeNodes();
        const watchDomCaptions = meeting || (!completeTimeline() && !sourceTrack?.cues?.length);
        const scopeRoot = meeting ? null : playerRoot();
        captionObserver.updateScope(watchDomCaptions ? (scopeRoot ? [scopeRoot] : nodes) : [], watchDomCaptions);
        const offsetMs = config.videoSubtitleOffsetMs, dm = config.videoSubtitleDisplayMode;
        const time = video ? video.currentTime - offsetMs / 1000 : 0;
        const cues = activeCues();
        const cue = cues.length ? selectVideoSubtitleCueAtOffset(cues, time * 1000, 0) : null;
        const rawSource = cues.length
            ? cue?.text || ''
            : sourceTrack?.cues?.length
                ? trackTextAt(sourceTrack, time, offsetMs)
                : (!request || timeline.status !== 'loading')
                    ? nodes.map(node => node.textContent || '').slice(-3).join(' ') || readPlatformTranscriptCue(platform, document, time)
                    : '';
        const source = normalizeVideoCaptionText(rawSource).slice(0, 3000);
        const human = dm === 'original-only' || (course && timeline.status === 'ready')
            ? '' : trackTextAt(targetTrack, time, offsetMs);
        if (!source) {
            pruneDisconnected();
            const shouldPrimeGap = Boolean(cues.length && video && !video.paused && dm !== 'original-only');
            clear(shouldPrimeGap);
            if (shouldPrimeGap) primeUpcomingCues(cues, time);
            return;
        }
        overlay.render({
            source,
            language: timeline.language || sourceTrack?.language || config.from || 'auto',
            cues,
            currentMs: time * 1000,
            bounds: selection?.bounds,
        });
        hideNodes(nodes);
        const nextSignature = `${fingerprint}:${dm}:${source}:${human}`;
        if (nextSignature === signature) { overlay.fit(); primeUpcomingCues(cues, time); return; }
        signature = nextSignature;
        const current = ++generation;
        overlay.setRetryHidden(true);
        const show = (text: string) => {
            if (disposed || current !== generation) return;
            overlay.setTranslatedText(text === source && dm === 'bilingual' ? '' : text);
            overlay.fit();
            if (hasControlBar) controlMenu.sync();
        };
        if (dm === 'original-only') {
            overlay.setTranslatedText('');
            cache.cancelPending(); overlay.fit();
            if (hasControlBar) controlMenu.sync();
            return;
        }
        if (human) { show(human); return; }
        const cached = cache.peek(source);
        if (cached !== undefined) {
            show(cached);
            primeUpcomingCues(cues, time);
            return;
        }
        overlay.setTranslatedText('');
        overlay.fit();
        const showFailure = () => {
            if (disposed || current !== generation) return;
            overlay.setTranslatedText(course || controlMenu.hasHost() ? '' : label('这句翻译失败'));
            overlay.setRetryHidden(false);
            overlay.fit();
            if (hasControlBar) controlMenu.sync();
        };
        void cache.request(source).then(text => {
            if (!text && cache.hasFailure(source)) showFailure();
            else show(text);
        }).catch(showFailure);
        primeUpcomingCues(cues, time);
    };

    const schedule = () => { if (!disposed && pendingTimer === undefined) pendingTimer = setTimeout(() => { pendingTimer = undefined; sync(); }, 80); };
    const played = (event: Event) => {
        const target = event.target as Element | null;
        if (target?.tagName !== 'VIDEO') return;
        if (course) lastPlayedVideo = target as HTMLVideoElement;
        resetClockThrottle();
        if (target === video || !video) { sync(); captionScheduler.start(); }
        else schedule();
    };
    const onDocumentPlay = (event: Event) => { if (event.target !== boundVideo) played(event); };
    const paused = () => { captionScheduler.stop(); };
    const invalidateLayout = () => { overlay.invalidateLayout(); schedule(); };
    const onViewportChange = () => { safeViewport = null; invalidateLayout(); };
    const onScroll = () => {
        if (disposed || scrollFrame !== undefined) return;
        if (typeof window.requestAnimationFrame === 'function') {
            scrollFrame = window.requestAnimationFrame(() => { scrollFrame = undefined; if (!disposed) sync(); });
        } else schedule();
    };
    const releaseUserControls = (event: MouseEvent) => {
        if (!event.isTrusted) return;
        const target = event.target as Node | null;
        if (target) meetingAutoCaption.releaseUserTarget(target);
    };
    const captionObserver = createPlatformCaptionObserver({
        document,
        captionSelector: PLATFORM_CAPTION_SELECTORS[platform],
        isMeeting: meeting,
        hasConnectedVideo: () => Boolean(video?.isConnected),
        hasCompleteTimeline: () => completeTimeline() || Boolean(sourceTrack?.cues?.length),
        onRelevantMutation: schedule,
    });
    const onClockVideoTick = (currentVideo: HTMLVideoElement) => {
        const cues = activeCues();
        if (cues.length > 0) {
            const cue = selectVideoSubtitleCueAtOffset(cues, (currentVideo.currentTime - config.videoSubtitleOffsetMs / 1000) * 1000, 0);
            const nextKey = cue ? `${cue.startMs}:${cue.text}` : '';
            if (nextKey !== lastClockCueKey) { lastClockCueKey = nextKey; sync(); }
            return;
        }
        const now = Date.now();
        if (now - lastClockSyncAt >= 250) { lastClockSyncAt = now; sync(); }
    };
    const captionScheduler = createPlatformCaptionScheduler({
        window, document, isMeeting: meeting, isDisposed: () => disposed, isEnabled: () => captionsEnabled(),
        getVideo: () => video, onVideoTick: onClockVideoTick, onMeetingTick: sync,
    });
    const handleVisibilityChange = () => {
        if (document.visibilityState === 'hidden') { captionScheduler.stop(); return; }
        resetClockThrottle(); captionScheduler.start(); sync();
    };
    const handlePageShow = () => {
        if (document.visibilityState === 'hidden') return;
        resetClockThrottle(); captionScheduler.start(); sync();
    };
    const handlePageHide = (event: PageTransitionEvent) => {
        if (event.persisted) captionScheduler.stop();
        else dispose();
    };
    const toggleGlobal = (on: boolean) => {
        const op = on ? 'addEventListener' : 'removeEventListener';
        const winOpts = on ? {passive: true, capture: true} : {capture: true};
        window[op]('scroll', onScroll, winOpts);
        window[op]('pageshow', handlePageShow);
        window[op]('pagehide', handlePageHide as EventListener);
        document[op]('visibilitychange', handleVisibilityChange);
        document[op]('seeking', schedule, true);
        document[op]('play', onDocumentPlay, true);
        document[op]('click', releaseUserControls as EventListener, true);
        document[op]('pointerdown', controlMenu.handleOutsidePointerDown, true);
        document.fonts?.[op]('loadingdone', invalidateLayout);
    };
    const unsubscribe = ports.subscribe(() => {
        const next = getVideoTranslationConfigFingerprint(config);
        if (next !== fingerprint) { fingerprint = next; cache.clear(); clear(); }
        sync();
    });
    const stopReadingMemory = subscribeVideoReadingMemoryChanges(() => {
        if (disposed) return;
        cache.clear(); clear(); sync();
    });
    const stopFullscreen = onFullscreenChange(document, onViewportChange);
    const stopObserveViewport = typeof window.requestAnimationFrame === 'function'
        ? observeVisualViewport(onViewportChange, window)
        : (() => {
            window.addEventListener('resize', onViewportChange);
            return () => window.removeEventListener('resize', onViewportChange);
        })();
    toggleGlobal(true);
    const unregisterActiveModeController = registerActiveVideoSubtitleModeController({
        isActive: shortcutPorts.isActive,
        getCurrentMode: () => (captionsEnabled() ? normalizeVideoSubtitleDisplayMode(config.videoSubtitleDisplayMode) : 'off'),
        switchMode: () => {
            if (!shortcutPorts.isActive()) return null;
            const nextMode = resolveNextVideoSubtitleMenuMode(
                normalizeVideoSubtitleDisplayMode(config.videoSubtitleDisplayMode),
                shortcutPorts.isVisible(),
                normalizeVideoSubtitleModeHotkeyAction(config.videoSubtitleModeHotkeyAction),
            );
            shortcutPorts.applyMode(nextMode);
            shortcutPorts.notify?.(nextMode);
            return nextMode;
        },
    });
    const dispose = () => {
        if (disposed) return;
        disposed = true;
        unregisterActiveModeController();
        syncKeydownListener();
        if (typeof globalThis.document !== 'undefined' && globalThis.document === document) clearVideoSubtitleModeNotice();
        courseTools?.destroy(); ai?.destroy(); clear(); cache.clear(); readings.destroy(); restoreCaptions(); meetingAutoCaption.restore(); unbindVideoEvents(); unbindTrackEvents(); timeline.clear(); controlMenu.remove();
        captionObserver.destroy(); captionScheduler.destroy(); if (pendingTimer !== undefined) clearTimeout(pendingTimer);
        if (scrollFrame !== undefined) window.cancelAnimationFrame?.(scrollFrame);
        unsubscribe(); stopReadingMemory(); stopFullscreen(); stopObserveViewport();
        toggleGlobal(false);
        overlay.destroy();
    };
    sync();
    return dispose;
}
