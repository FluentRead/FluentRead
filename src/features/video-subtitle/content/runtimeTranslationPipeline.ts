/**
 * @file src/features/video-subtitle/content/runtimeTranslationPipeline.ts
 * 文件职责：封装 YouTube、X 与 HTML 媒体字幕运行时的稳定防抖、渐进式整句对齐、单飞翻译循环与双语同步渲染状态机。
 * 主要内容：管理稳定等待计时器、渐进 cue 身份、normalizedCaptionActive 标记及单飞翻译循环；按当前显示模式格式化可见译文，协调 X 整对字幕同步显示与 YouTube 原生/归一化定位切换，在切换字幕、seek、关闭或销毁时精确作废过期异步结果。
 * 模块边界：不直接创建播放器菜单、配置订阅或 AI 采集会话，仅通过注入端口读写 DOM 容器、翻译缓存、读音控制器与播放时钟。
 */
import type {Config} from '@/src/core/config/model';
import {hasDistinctTranslation} from '@/src/core/translation/result';
import {resolveCaptionStabilityDelay, isYoutubeLivePlayer} from './liveCaptionDebounce';
import {
    cleanVideoCaptionForTranslation,
    findActiveVideoCaptionCue,
    normalizeVideoCaptionText,
    revealVideoSubtitleTranslation,
    selectProgressiveVideoCaptionCue,
    selectYoutubeCaptionCue,
    type YoutubeCueSelection,
} from './subtitleLogic';
import {isVideoSubtitleInTargetLanguage} from './subtitleLanguage';
import type {VideoTranslationCache} from './translationCache';
import type {VideoSubtitleCue} from './youtubeSubtitleData';
import {
    VIDEO_AI_CAPTION_CONTAINER_ID,
    VIDEO_CAPTION_CONTAINER_SELECTOR,
    VIDEO_CAPTION_MAX_WAIT_MS,
    VIDEO_CAPTION_STABILITY_MS,
    VIDEO_NORMALIZED_CAPTION_CLASS,
    VIDEO_SUBTITLE_PANEL_ACTIVE_CLASS,
    VIDEO_SUBTITLE_PANEL_ID,
    applyVideoDisplayState,
    clearRenderedVideoTranslation,
    deactivateNormalizedVideoCaption,
    findCaptionContainer,
    findVideoPlayer,
    getOrCreateTranslationOverlay,
    normalizeVideoSubtitleDisplayMode,
    syncTranslationOverlayPosition,
    writeVideoCaptionText,
} from './ui';

export const getProgressiveCueKey = (cue: VideoSubtitleCue): string =>
    `${(cue as VideoSubtitleCue & {cueId?: string}).cueId || cue.startMs}:${normalizeVideoCaptionText(cue.text)}`;

export interface RuntimeTranslationPipelinePorts {
    doc: Document;
    cfg: Config;
    dead: () => boolean;
    isYt: () => boolean;
    isMedia: () => boolean;
    canTx: () => boolean;
    hide: () => boolean;
    video: () => HTMLMediaElement | null;
    player: () => HTMLElement | null;
    epoch: () => number;
    trackVer: () => number;
    cues: () => VideoSubtitleCue[];
    offset: () => number;
    now: () => number;
    adj: () => boolean;
    adjCue: () => VideoSubtitleCue | null;
    mapCue: (cue: VideoSubtitleCue | null) => VideoSubtitleCue | null;
    readText: (container: Element | null) => string;
    syncX: () => HTMLElement | null;
    human: (timeMs: number) => string;
    tx: (source: string, prefetch?: boolean, cue?: VideoSubtitleCue) => Promise<string>;
    tr: Pick<VideoTranslationCache, 'peek' | 'hasFailure' | 'cancelPending'>;
    reading: {
        enabled(): boolean;
        state: {status: string};
        clear(): void;
        renderCaption(player: HTMLElement, container: HTMLElement, source: string, translation: string): void;
    };
    coarse: () => boolean;
    clock: () => void;
    unobs: () => void;
    ui: () => void;
}

export interface RuntimeTranslationPipeline {
    cue(): VideoSubtitleCue | null;
    lastTx(): string;
    clearSrc(): void;
    reset(preserveCaptionWait?: boolean, preserveReading?: boolean): void;
    cancelWait(): void;
    update(syncedXContainer?: HTMLElement): void;
    destroy(): void;
}

/** 创建字幕防抖、渐进式整句对齐与单飞翻译渲染管线。 */
export function createRuntimeTranslationPipeline(ports: RuntimeTranslationPipelinePorts): RuntimeTranslationPipeline {
    const {
        doc, cfg, dead, isYt, isMedia, canTx, hide, video, player: getPlayer, epoch, trackVer,
        cues: getCues, offset, now, adj, adjCue, mapCue, readText, syncX, human: getHuman,
        tx, tr, reading, coarse, clock, unobs, ui,
    } = ports;
    let generation = 0;
    let lastSource = '';
    let lastTranslatedSource = '';
    let lastTranslatedText = '';
    let humanCaptionKey = '';
    let pendingTranslationSource = '';
    let pendingTranslationOverlay: HTMLElement | null = null;
    let translationLoopRunning = false;
    let stableCaptionTimer: ReturnType<typeof setTimeout> | undefined;
    let stableCaptionSource = '';
    let stableCaptionOverlay: HTMLElement | null = null;
    let stableCaptionStartedAt: number | undefined;
    let progressiveCueKey = '';
    let progressiveCue: VideoSubtitleCue | null = null;
    let progressiveTranslation = '';
    let normalizedCaptionActive = false;

    const deactivateNormalizedCaption = () => {
        deactivateNormalizedVideoCaption(doc);
        normalizedCaptionActive = false;
    };

    const clearProgressiveCaption = () => {
        progressiveCueKey = '';
        progressiveCue = null;
        progressiveTranslation = '';
        deactivateNormalizedCaption();
    };

    const cancelStableCaption = () => {
        if (stableCaptionTimer) clearTimeout(stableCaptionTimer);
        stableCaptionTimer = undefined;
        stableCaptionSource = '';
        stableCaptionOverlay = null;
        stableCaptionStartedAt = undefined;
    };

    const clearLast = () => {
        lastSource = '';
        lastTranslatedSource = '';
        lastTranslatedText = '';
    };

    const isStale = (g: number, e: number, v: HTMLMediaElement | null) =>
        g !== generation || e !== epoch() || v !== video();

    const draw = (p: HTMLElement, c: HTMLElement, s: string, t: string) => reading.renderCaption(p, c, s, t);

    const reset = (preserveCaptionWait = false, preserveReading = false) => {
        if (!preserveCaptionWait) cancelStableCaption();
        generation += 1;
        if (!preserveReading) reading.clear();
        clearLast();
        humanCaptionKey = '';
        pendingTranslationSource = '';
        pendingTranslationOverlay = null;
        clearProgressiveCaption();
        clearRenderedVideoTranslation(doc, preserveReading);
        doc.getElementById(VIDEO_SUBTITLE_PANEL_ID)?.classList.remove(VIDEO_SUBTITLE_PANEL_ACTIVE_CLASS);
    };

    const resolvePlayer = () => getPlayer() || (isYt() ? findVideoPlayer() : null);

    const resolveCaptionContainer = (): HTMLElement | null => {
        if (isYt()) {
            const activePlayer = getPlayer();
            const scoped = activePlayer?.querySelector<HTMLElement>(VIDEO_CAPTION_CONTAINER_SELECTOR);
            if (scoped) return scoped;
        }
        return findCaptionContainer();
    };

    const visibleTranslation = (translation: string, source: string): string =>
        hasDistinctTranslation(normalizeVideoCaptionText(source), normalizeVideoCaptionText(translation)) ? translation
            : normalizeVideoSubtitleDisplayMode(cfg.videoSubtitleDisplayMode) === 'translation-only' ? source : '';

    const renderSynchronizedXCaption = (container: HTMLElement, source: string, translation?: string) => {
        const player = getPlayer();
        if (!player) return;
        const result = translation || (isVideoSubtitleInTargetLanguage(source, cfg.to) ? source : '');
        normalizedCaptionActive = true;
        draw(player, container, result || tr.hasFailure(source) ? source : '', visibleTranslation(result, source));
    };

    const findActiveProgressiveCue = () => findActiveVideoCaptionCue(getCues(), now());

    const selectProgressiveCue = (source: string, selection?: YoutubeCueSelection): VideoSubtitleCue | null => {
        if (adj()) return adjCue();
        if (isYt()) {
            const cues = getCues(), currentMs = now();
            if (selection && selection.cues === cues && selection.source === source && selection.currentMs === currentMs) return selection.cue;
            return selectYoutubeCaptionCue(cues, source, currentMs).cue;
        }
        return selectProgressiveVideoCaptionCue(getCues(), source, now());
    };

    const renderProgressiveCaption = (cue: VideoSubtitleCue, source: string, overlay: HTMLElement, container: HTMLElement) => {
        if (isMedia()) {
            renderSynchronizedXCaption(container, cue.text, progressiveTranslation);
            return;
        }
        if (!progressiveTranslation) return;
        if (!visibleTranslation(progressiveTranslation, cue.text)) {
            writeVideoCaptionText(overlay, '');
            syncTranslationOverlayPosition(container);
            return;
        }
        const revealed = normalizedCaptionActive
            ? progressiveTranslation.trim()
            : revealVideoSubtitleTranslation(progressiveTranslation, source, cue.text);
        writeVideoCaptionText(overlay, revealed);
        syncTranslationOverlayPosition(container);
    };

    const updateProgressiveCaption = (source: string, overlay: HTMLElement, container: HTMLElement, player: HTMLElement, selection?: YoutubeCueSelection): boolean => {
        const cue = mapCue(selectProgressiveCue(source, selection));
        if (!cue) return false;

        cancelStableCaption();
        const cueKey = getProgressiveCueKey(cue);
        if (cueKey !== progressiveCueKey) {
            deactivateNormalizedCaption();
            progressiveCueKey = cueKey;
            progressiveCue = cue;
            const cleanedCueText = cleanVideoCaptionForTranslation(cue.text, cfg.videoSkipNonSpeechTags !== false);
            progressiveTranslation = cleanedCueText ? (tr.peek(cleanedCueText) || '') : '';
            ++generation;
            lastTranslatedSource = '';
            lastTranslatedText = '';
            if (!progressiveTranslation) writeVideoCaptionText(overlay, '');
        } else {
            progressiveCue = cue;
        }
        clock();

        const syntheticCaptionActive = container.id === VIDEO_AI_CAPTION_CONTAINER_ID;
        const captionDiffersFromCue = normalizeVideoCaptionText(source) !== normalizeVideoCaptionText(cue.text);
        normalizedCaptionActive ||= captionDiffersFromCue || syntheticCaptionActive || isYt();
        lastSource = source;
        if (normalizedCaptionActive) {
            if (isMedia()) renderSynchronizedXCaption(container, cue.text, progressiveTranslation);
            else draw(player, container, cue.text, progressiveTranslation ? visibleTranslation(progressiveTranslation, cue.text).trim() : '');
        } else renderProgressiveCaption(cue, source, overlay, container);
        if (progressiveTranslation) return true;
        if (!cleanVideoCaptionForTranslation(cue.text, cfg.videoSkipNonSpeechTags !== false)) return true;

        const requestGeneration = generation;
        const requestCueKey = cueKey;
        const requestTrackVersion = trackVer();
        const requestMediaEpoch = epoch();
        const requestVideo = video();
        void tx(cue.text, false, cue).then((translated) => {
            const result = typeof translated === 'string' ? translated.trim() : '';
            if (!result || dead() || requestTrackVersion !== trackVer()
                || isStale(requestGeneration, requestMediaEpoch, requestVideo) || requestCueKey !== progressiveCueKey) return;
            if (video()?.seeking || !canTx()) return;
            progressiveTranslation = result;

            const currentContainer = resolveCaptionContainer();
            const currentSource = readText(currentContainer);
            const currentCue = mapCue(currentSource ? selectProgressiveCue(currentSource) : findActiveProgressiveCue());
            const currentCueKey = currentCue ? getProgressiveCueKey(currentCue) : '';
            if (!currentContainer || !currentSource || currentCueKey !== requestCueKey) return;
            lastSource = currentSource;
            renderProgressiveCaption(currentCue!, currentSource, overlay, currentContainer);
        }).catch((error) => {
            if (!dead() && !isStale(requestGeneration, requestMediaEpoch, requestVideo)) {
                if (isMedia()) updateCaption();
                ui();
                console.warn('[FluentRead] 视频字幕前置翻译失败', error);
            }
        });

        return true;
    };

    const startTranslationLoop = () => {
        if (translationLoopRunning) return;
        translationLoopRunning = true;
        void (async () => {
            try {
                while (!dead() && pendingTranslationSource) {
                    const nextSource = pendingTranslationSource;
                    const nextOverlay = pendingTranslationOverlay;
                    pendingTranslationSource = '';
                    pendingTranslationOverlay = null;
                    const requestGeneration = generation;
                    const requestMediaEpoch = epoch();
                    const requestVideo = video();
                    try {
                        const translated = await tx(nextSource);
                        if (!nextOverlay || dead() || video()?.seeking || !canTx()
                            || isStale(requestGeneration, requestMediaEpoch, requestVideo) || nextSource !== lastSource) continue;
                        const result = typeof translated === 'string' ? translated.trim() : '';
                        lastTranslatedSource = nextSource;
                        lastTranslatedText = result;
                        const shown = visibleTranslation(result, nextSource);
                        const currentContainer = resolveCaptionContainer();
                        if (!currentContainer || readText(currentContainer) !== nextSource) continue;
                        if (isMedia()) { renderSynchronizedXCaption(currentContainer, nextSource, result); continue; }
                        if (!shown) continue;
                        writeVideoCaptionText(nextOverlay, shown);
                        syncTranslationOverlayPosition(currentContainer);
                    } catch (error) {
                        if (!dead() && !isStale(requestGeneration, requestMediaEpoch, requestVideo)) {
                            if (isMedia()) {
                                const container = resolveCaptionContainer();
                                if (container && readText(container) === nextSource) renderSynchronizedXCaption(container, nextSource);
                            }
                            ui();
                            console.warn('[FluentRead] 视频字幕翻译失败', error);
                        }
                    }
                }
            } finally {
                translationLoopRunning = false;
            }
        })();
    };

    const commitStableCaption = (source: string, overlay: HTMLElement, container: HTMLElement, player: HTMLElement) => {
        if (dead() || readText(container) !== source || source === lastSource) return;

        lastSource = source;
        ++generation;
        lastTranslatedSource = '';
        lastTranslatedText = '';
        writeVideoCaptionText(overlay, '');
        if (container.id === VIDEO_AI_CAPTION_CONTAINER_ID || isYt()) {
            draw(player, container, isMedia() ? '' : source, '');
            normalizedCaptionActive = true;
        }
        const cleanedSource = cleanVideoCaptionForTranslation(source, cfg.videoSkipNonSpeechTags !== false);
        if (!cleanedSource) {
            pendingTranslationSource = '';
            pendingTranslationOverlay = null;
            return;
        }
        const cached = tr.peek(cleanedSource);
        if (cached !== undefined) {
            lastTranslatedSource = source;
            lastTranslatedText = cached;
            writeVideoCaptionText(overlay, visibleTranslation(cached, source));
            if (isMedia()) renderSynchronizedXCaption(container, source, cached);
            pendingTranslationSource = '';
            pendingTranslationOverlay = null;
            syncTranslationOverlayPosition(container);
            return;
        }
        pendingTranslationSource = source;
        pendingTranslationOverlay = overlay;
        if (isMedia()) renderSynchronizedXCaption(container, source);
        startTranslationLoop();
    };

    const scheduleStableCaption = (source: string, overlay: HTMLElement, previousSource: string) => {
        if (stableCaptionTimer && stableCaptionSource === source) return;
        const nowMs = performance.now();
        const player = resolvePlayer();
        const decision = resolveCaptionStabilityDelay({
            previousSource,
            nextSource: source,
            startedAtMs: stableCaptionStartedAt,
            nowMs,
            isYoutubeLive: isYt() && isYoutubeLivePlayer(player, video()),
            baseStabilityMs: VIDEO_CAPTION_STABILITY_MS,
            baseMaxWaitMs: VIDEO_CAPTION_MAX_WAIT_MS,
        });
        const startedAt = decision.resetStartedAt ? nowMs : stableCaptionStartedAt!;
        cancelStableCaption();
        if (decision.delayMs === 0) {
            const container = resolveCaptionContainer();
            if (container && player && readText(container) === source) {
                commitStableCaption(source, overlay.isConnected ? overlay : getOrCreateTranslationOverlay(player), container, player);
            }
            return;
        }
        stableCaptionStartedAt = startedAt;
        stableCaptionSource = source;
        stableCaptionOverlay = overlay;
        const requestMediaEpoch = epoch();
        stableCaptionTimer = setTimeout(() => {
            stableCaptionTimer = undefined;
            const nextSource = stableCaptionSource, nextOverlay = stableCaptionOverlay;
            stableCaptionSource = '';
            stableCaptionOverlay = null;
            stableCaptionStartedAt = undefined;
            if (dead() || !nextSource || requestMediaEpoch !== epoch()) return;
            const container = resolveCaptionContainer();
            const activePlayer = resolvePlayer();
            if (!container || !activePlayer || readText(container) !== nextSource) return;
            commitStableCaption(nextSource, nextOverlay?.isConnected ? nextOverlay : getOrCreateTranslationOverlay(activePlayer), container, activePlayer);
        }, decision.delayMs);
    };

    const updateCaption = (syncedXContainer?: HTMLElement) => {
        if (dead()) return;
        if (hide()) { reset(); return; }
        if (isYt() && video()?.seeking) { reset(); return; }

        const container = syncedXContainer || (isMedia() ? syncX() : null) || resolveCaptionContainer();
        if (!container) {
            unobs();
            reset();
            return;
        }

        container.classList.add('notranslate');
        applyVideoDisplayState(container);
        const displayMode = normalizeVideoSubtitleDisplayMode(cfg.videoSubtitleDisplayMode);
        const player = resolvePlayer();
        if (!player) return;
        const source = readText(container);
        const enabled = cfg.on && cfg.videoTranslationEnabled && cfg.videoSubtitleVisible !== false;
        if (!enabled || displayMode === 'original-only') {
            if (enabled) {
                if (!source) {
                    reset();
                    if (adj()) container.classList.add(VIDEO_NORMALIZED_CAPTION_CLASS);
                    return;
                }
                const youtubeSelection = isYt() && !adj()
                    ? selectYoutubeCaptionCue(getCues(), source, now()) : undefined;
                if (youtubeSelection?.stale) return reset();
                const matchedCue = adj() ? adjCue()
                    : isYt() ? youtubeSelection?.cue || null : selectProgressiveCue(source);
                const original = matchedCue?.text || source;
                const nextCueKey = matchedCue ? getProgressiveCueKey(matchedCue) : '';
                cancelStableCaption();
                if (original === lastSource && normalizedCaptionActive && progressiveCueKey === nextCueKey
                    && !(reading.enabled() && reading.state.status === 'idle')) {
                    progressiveCue = matchedCue;
                    if (matchedCue) clock();
                    return;
                }
                if (original !== lastSource || progressiveCueKey !== nextCueKey) {
                    generation += 1;
                    lastSource = original;
                    lastTranslatedSource = '';
                    lastTranslatedText = '';
                    pendingTranslationSource = '';
                    pendingTranslationOverlay = null;
                    progressiveCueKey = nextCueKey;
                    progressiveCue = matchedCue;
                    progressiveTranslation = '';
                }
                if (matchedCue) clock();
                draw(player, container, original, '');
                normalizedCaptionActive = true;
                return;
            }
            reset();
            return;
        }

        const overlay = getOrCreateTranslationOverlay(player);
        if (!source) {
            reset();
            if (adj()) container.classList.add(VIDEO_NORMALIZED_CAPTION_CLASS);
            return;
        }

        let youtubeSelection: YoutubeCueSelection | undefined;
        if (isYt() && !adj()) {
            const cues = getCues(), currentMs = now();
            youtubeSelection = {...selectYoutubeCaptionCue(cues, source, currentMs), cues, source, currentMs};
        }
        if (youtubeSelection?.stale) return reset();
        const human = cfg.videoPreferHumanSubtitles && isYt()
            ? getHuman((youtubeSelection?.currentMs ?? now()) - offset()) : '';
        if (human) {
            const original = youtubeSelection?.cue?.text || source;
            const key = `${original}:${human}`;
            if (key !== humanCaptionKey) {
                reset();
                tr.cancelPending();
                humanCaptionKey = key;
            }
            normalizedCaptionActive = true;
            draw(player, container, original, visibleTranslation(human, original));
            return;
        }
        if (humanCaptionKey) reset();
        if (updateProgressiveCaption(source, overlay, container, player, youtubeSelection)) return;

        if (progressiveCueKey) {
            clearProgressiveCaption();
            clearLast();
            writeVideoCaptionText(overlay, '');
        }

        const compactYoutube = isYt() && (reading.enabled() || (player.clientWidth || player.getBoundingClientRect().width) <= 600 || coarse());
        if (compactYoutube) {
            normalizedCaptionActive = true;
            draw(player, container, source, lastTranslatedSource === source ? visibleTranslation(lastTranslatedText, source) : '');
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

        const previousCaptionSource = stableCaptionSource || lastSource;
        if (isYt() && source !== stableCaptionSource) {
            reset(true, true);
            draw(player, container, source, '');
            normalizedCaptionActive = true;
        }

        if (isMedia() || tr.peek(source) !== undefined) commitStableCaption(source, overlay, container, player);
        else scheduleStableCaption(source, overlay, previousCaptionSource);
    };

    return {
        cue: () => progressiveCue,
        lastTx: () => lastTranslatedText,
        clearSrc: () => { lastSource = ''; },
        reset,
        cancelWait: cancelStableCaption,
        update: updateCaption,
        destroy: () => {
            generation += 1;
            pendingTranslationSource = '';
            pendingTranslationOverlay = null;
            cancelStableCaption();
        },
    };
}
