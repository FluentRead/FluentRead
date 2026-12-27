/**
 * @file src/features/video-subtitle/content/activeStudyController.ts
 * 文件职责：为视频字幕提供主动学习播放控制（句末自动暂停与三种恢复策略、单句重复与盲听渐显、静音跳过精听、±100ms 字幕偏移微调与播放进度 LRU 记忆）。
 * 主要内容：导出纯时间轴/暂停时长/进度 LRU 计算函数，以及可绑定/解绑 HTMLMediaElement 的 ActiveStudyController；在用户主动 seek/play/pause 时立即取消待执行的自动恢复，销毁时彻底释放全部事件监听与计时器。
 * 模块边界：不直接读写全局配置存储或创建 DOM 节点；通过可注入的存储端口与回调和 runtime.ts / sentencePlayback.ts 协同。
 */
import type {VideoSubtitleCue} from './youtubeSubtitleData';

export type ActiveStudyMedia = Pick<HTMLMediaElement,
    'currentTime' | 'paused' | 'seeking' | 'ended' | 'isConnected' | 'play' | 'pause' | 'addEventListener' | 'removeEventListener'>
    & Partial<Pick<HTMLMediaElement, 'playbackRate' | 'duration'>>;

export type AutoPauseResumeMode = 'manual' | 'fixed' | 'subtitleLength';

export type AutoPausePlan =
    | {readonly mode: 'manual'}
    | {readonly mode: 'fixed'; readonly fixedDurationMs: number; readonly delayMs?: number}
    | {
        readonly mode: 'subtitleLength';
        readonly msPerChar: number;
        readonly minDurationMs: number;
        readonly maxDurationMs: number;
        readonly delayMs?: number;
    };

export interface ActiveStudyOptions {
    autoPauseEnabled: boolean;
    autoPausePlan: AutoPausePlan;
    repeatCount: number;
    repeatsBeforeShowingSubtitles: number;
    condensedMode: boolean;
    minimumSkipIntervalMs: number;
    leadInPaddingMs: number;
    subtitleOffsetMs: number;
    offsetStepMs: number;
    maxSavedPositions: number;
}

export interface ActiveStudyState {
    autoPaused: boolean;
    autoResumePending: boolean;
    currentCueIndex: number;
    currentPass: number;
    repeatCount: number;
    subtitlesHidden: boolean;
    condensedMode: boolean;
    subtitleOffsetMs: number;
    activeMediaKey: string;
}

export interface PlaybackPositionEntry {
    key: string;
    positionMs: number;
    updatedAt: number;
}

export interface PlaybackPositionStorage {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
}

export interface ActiveStudyTimerPorts {
    setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
    clearTimeout(id: ReturnType<typeof setTimeout>): void;
    setInterval(callback: () => void, ms: number): ReturnType<typeof setInterval>;
    clearInterval(id: ReturnType<typeof setInterval>): void;
    now(): number;
}

export interface ActiveStudyControllerPorts {
    storage?: PlaybackPositionStorage;
    timers?: Partial<ActiveStudyTimerPorts>;
    onStateChange?: (state: ActiveStudyState) => void;
    onOffsetChange?: (offsetMs: number) => void;
    onAutoResumeError?: (error: unknown) => void;
}

export const PLAYBACK_POSITION_STORAGE_KEY = 'fluent-read:video-playback-positions';
export const PLAYBACK_POSITION_SAVE_INTERVAL_MS = 10_000;
export const MIN_REMEMBERED_POSITION_MS = 30_000;
export const MAX_REMEMBERED_COMPLETION_RATIO = 0.95;
export const DEFAULT_MAX_SAVED_POSITIONS = 25;
export const DEFAULT_SUBTITLE_OFFSET_STEP_MS = 100;
export const MAX_SUBTITLE_OFFSET_MS = 30_000;
export const DEFAULT_MINIMUM_SKIP_INTERVAL_MS = 1_500;
export const DEFAULT_LEAD_IN_PADDING_MS = 250;

const CUE_END_EPSILON_MS = 80;
const MIN_SKIP_ADVANCE_MS = 50;

export const DEFAULT_ACTIVE_STUDY_OPTIONS: ActiveStudyOptions = {
    autoPauseEnabled: false,
    autoPausePlan: {mode: 'manual'},
    repeatCount: 1,
    repeatsBeforeShowingSubtitles: 0,
    condensedMode: false,
    minimumSkipIntervalMs: DEFAULT_MINIMUM_SKIP_INTERVAL_MS,
    leadInPaddingMs: DEFAULT_LEAD_IN_PADDING_MS,
    subtitleOffsetMs: 0,
    offsetStepMs: DEFAULT_SUBTITLE_OFFSET_STEP_MS,
    maxSavedPositions: DEFAULT_MAX_SAVED_POSITIONS,
};

/** 统计字幕中的可读字符数（去除空白与常见标点），用于按句长计算自动暂停时长。 */
export function countReadableSubtitleChars(text: string): number {
    return text.replace(/[\s\p{P}\p{S}]+/gu, '').length;
}

/** 计算句末自动暂停的恢复延迟毫秒数；manual 模式返回 null。 */
export function computeAutoPauseResumeMs(plan: AutoPausePlan, text: string): number | null {
    if (plan.mode === 'manual') return null;
    const delayMs = typeof plan.delayMs === 'number' && Number.isFinite(plan.delayMs) && plan.delayMs > 0 ? plan.delayMs : 0;
    if (plan.mode === 'fixed') {
        const fixed = Number.isFinite(plan.fixedDurationMs) && plan.fixedDurationMs > 0 ? plan.fixedDurationMs : 0;
        return Math.round(fixed + delayMs);
    }
    const chars = countReadableSubtitleChars(text);
    const msPerChar = Number.isFinite(plan.msPerChar) && plan.msPerChar > 0 ? plan.msPerChar : 0;
    const minMs = Number.isFinite(plan.minDurationMs) && plan.minDurationMs > 0 ? plan.minDurationMs : 0;
    const maxMs = Number.isFinite(plan.maxDurationMs) && plan.maxDurationMs > 0 ? plan.maxDurationMs : 0;
    const raw = Math.max(minMs, chars * msPerChar);
    const clamped = maxMs > 0 ? Math.min(maxMs, raw) : raw;
    return Math.round(clamped + delayMs);
}

/** 将字幕校时偏移约束在安全范围 [-30000, 30000] 内并取整。 */
export function clampSubtitleOffsetMs(offsetMs: number): number {
    if (!Number.isFinite(offsetMs)) return 0;
    return Math.max(-MAX_SUBTITLE_OFFSET_MS, Math.min(MAX_SUBTITLE_OFFSET_MS, Math.round(offsetMs)));
}

function cueContainsTime(cue: VideoSubtitleCue, currentMs: number, offsetMs: number): boolean {
    const start = cue.startMs + offsetMs;
    return currentMs >= start && currentMs < start + cue.durationMs;
}

/** 在已按 startMs 排序的字幕列表中查找当前时刻（含偏移）命中的 cue 索引；先 O(1) 检查提示/相邻项，再回退二分查找；未命中返回 -1。 */
export function findCueIndexAtTime(
    cues: readonly VideoSubtitleCue[],
    currentMs: number,
    offsetMs = 0,
    hintIndex = -1,
): number {
    if (!Number.isFinite(currentMs) || cues.length === 0) return -1;
    if (hintIndex >= 0 && hintIndex < cues.length) {
        if (cueContainsTime(cues[hintIndex], currentMs, offsetMs)) return hintIndex;
        const nextIndex = hintIndex + 1;
        if (nextIndex < cues.length && cueContainsTime(cues[nextIndex], currentMs, offsetMs)) return nextIndex;
    }
    let lo = 0;
    let hi = cues.length - 1;
    let candidate = -1;
    while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        if (cues[mid].startMs + offsetMs <= currentMs) {
            candidate = mid;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return candidate >= 0 && cueContainsTime(cues[candidate], currentMs, offsetMs) ? candidate : -1;
}

/**
 * 静音跳过（精听模式）目标计算：若当前不在任何字幕内，且距下一条字幕的静音空档达到
 * minimumSkipIntervalMs，则返回保留 leadInPaddingMs 的跳转目标毫秒数；否则返回 null。
 */
export function findSilenceSkipTargetMs(
    cues: readonly VideoSubtitleCue[],
    currentMs: number,
    offsetMs = 0,
    minimumSkipIntervalMs = DEFAULT_MINIMUM_SKIP_INTERVAL_MS,
    leadInPaddingMs = DEFAULT_LEAD_IN_PADDING_MS,
): number | null {
    if (!Number.isFinite(currentMs) || cues.length === 0) return null;
    let lo = 0;
    let hi = cues.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (cues[mid].startMs + offsetMs <= currentMs) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    if (lo > 0 && cueContainsTime(cues[lo - 1], currentMs, offsetMs)) return null;
    if (lo >= cues.length) return null;
    const minSkip = Math.max(0, minimumSkipIntervalMs);
    const padding = Math.max(0, leadInPaddingMs);
    const nextStart = cues[lo].startMs + offsetMs;
    if (nextStart - currentMs < minSkip) return null;
    const target = Math.max(currentMs, nextStart - padding);
    return target > currentMs + MIN_SKIP_ADVANCE_MS ? Math.round(target) : null;
}

/** 判断播放位置是否满足记忆阈值（>= 30s 且未超过 95% 完成度）。 */
export function shouldRememberPlaybackPosition(positionMs: number, durationMs?: number): boolean {
    if (!Number.isFinite(positionMs) || positionMs < MIN_REMEMBERED_POSITION_MS) return false;
    if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) {
        if (positionMs / durationMs > MAX_REMEMBERED_COMPLETION_RATIO) return false;
    }
    return true;
}

/** 有界 LRU 插入/更新播放进度记录，最新访问置于表头，超出上限淘汰最旧项。 */
export function upsertPlaybackPositionLru(
    entries: readonly PlaybackPositionEntry[],
    key: string,
    positionMs: number,
    maxEntries = DEFAULT_MAX_SAVED_POSITIONS,
    now = Date.now(),
): PlaybackPositionEntry[] {
    const limit = Math.max(1, Math.floor(maxEntries));
    const filtered = entries.filter(entry => entry.key !== key);
    return [{key, positionMs: Math.round(positionMs), updatedAt: now}, ...filtered].slice(0, limit);
}

/** 从播放进度列表中移除指定媒体键。 */
export function removePlaybackPositionLru(
    entries: readonly PlaybackPositionEntry[],
    key: string,
): PlaybackPositionEntry[] {
    return entries.filter(entry => entry.key !== key);
}

function getDefaultStorage(): PlaybackPositionStorage | null {
    try {
        if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
    } catch { /* 隐私模式或禁用存储时回退内存。 */ }
    return null;
}

/** 有界 LRU 播放进度记忆器，支持注入存储并在不可用时自动降级到内存保存。 */
export class PlaybackPositionMemory {
    private readonly storage: PlaybackPositionStorage | null;
    private readonly maxEntries: number;
    private readonly now: () => number;
    private fallbackEntries: PlaybackPositionEntry[] = [];

    constructor(options: {storage?: PlaybackPositionStorage; maxEntries?: number; now?: () => number} = {}) {
        this.storage = options.storage ?? getDefaultStorage();
        this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_SAVED_POSITIONS));
        this.now = options.now ?? (() => Date.now());
    }

    list(): PlaybackPositionEntry[] {
        if (!this.storage) return this.fallbackEntries.slice();
        try {
            const raw = this.storage.getItem(PLAYBACK_POSITION_STORAGE_KEY);
            if (!raw) return [];
            const parsed = JSON.parse(raw);
            if (!Array.isArray(parsed)) return [];
            return parsed.filter((item): item is PlaybackPositionEntry =>
                Boolean(item) && typeof item === 'object'
                && typeof (item as PlaybackPositionEntry).key === 'string'
                && Number.isFinite((item as PlaybackPositionEntry).positionMs)
                && Number.isFinite((item as PlaybackPositionEntry).updatedAt),
            );
        } catch {
            return this.fallbackEntries.slice();
        }
    }

    private persist(entries: PlaybackPositionEntry[]): void {
        this.fallbackEntries = entries;
        if (!this.storage) return;
        try {
            this.storage.setItem(PLAYBACK_POSITION_STORAGE_KEY, JSON.stringify(entries));
        } catch { /* 存储配额满时保留内存副本。 */ }
    }

    get(key: string): number | null {
        if (!key) return null;
        const found = this.list().find(entry => entry.key === key);
        return found ? found.positionMs : null;
    }

    save(key: string, positionMs: number, durationMs?: number): boolean {
        if (!key) return false;
        const current = this.list();
        if (!shouldRememberPlaybackPosition(positionMs, durationMs)) {
            this.persist(removePlaybackPositionLru(current, key));
            return false;
        }
        this.persist(upsertPlaybackPositionLru(current, key, positionMs, this.maxEntries, this.now()));
        return true;
    }

    remove(key: string): void {
        if (!key) return;
        this.persist(removePlaybackPositionLru(this.list(), key));
    }
}

function clampPositiveInt(value: number, min: number): number {
    if (!Number.isFinite(value)) return min;
    return Math.max(min, Math.floor(value));
}

/** 主动学习播放控制器：统一编排句末自动暂停、重复盲听、静音跳过、字幕偏移与进度记忆。 */
export class ActiveStudyController {
    private options: ActiveStudyOptions;
    private readonly timers: ActiveStudyTimerPorts;
    private readonly memory: PlaybackPositionMemory;
    private readonly onStateChange: (state: ActiveStudyState) => void;
    private readonly onOffsetChange?: (offsetMs: number) => void;
    private readonly onAutoResumeError?: (error: unknown) => void;

    private media: ActiveStudyMedia | null = null;
    private activeMediaKey = '';
    private cues: VideoSubtitleCue[] = [];
    private autoPaused = false;
    private autoResumeTimer: ReturnType<typeof setTimeout> | null = null;
    private positionSaveInterval: ReturnType<typeof setInterval> | null = null;
    private trackedCueIndex = -1;
    private lastCompletedCueIndex = -1;
    private currentPass = 0;
    private expectedSeekMs: number | null = null;
    private internalPause = false;
    private destroyed = false;

    private readonly studyListeners: Array<[string, () => void]>;
    private readonly playbackListeners: Array<[string, () => void]>;
    private studyListenersBound = false;
    private playbackListenersBound = false;
    private visibilityListenerBound = false;

    constructor(
        initialOptions: Partial<ActiveStudyOptions> = {},
        ports: ActiveStudyControllerPorts = {},
    ) {
        this.options = {
            ...DEFAULT_ACTIVE_STUDY_OPTIONS,
            ...initialOptions,
            repeatCount: clampPositiveInt(initialOptions.repeatCount ?? DEFAULT_ACTIVE_STUDY_OPTIONS.repeatCount, 1),
            repeatsBeforeShowingSubtitles: clampPositiveInt(
                initialOptions.repeatsBeforeShowingSubtitles ?? DEFAULT_ACTIVE_STUDY_OPTIONS.repeatsBeforeShowingSubtitles,
                0,
            ),
            subtitleOffsetMs: clampSubtitleOffsetMs(initialOptions.subtitleOffsetMs ?? DEFAULT_ACTIVE_STUDY_OPTIONS.subtitleOffsetMs),
            offsetStepMs: clampPositiveInt(initialOptions.offsetStepMs ?? DEFAULT_ACTIVE_STUDY_OPTIONS.offsetStepMs, 1),
            maxSavedPositions: clampPositiveInt(initialOptions.maxSavedPositions ?? DEFAULT_ACTIVE_STUDY_OPTIONS.maxSavedPositions, 1),
        };
        this.timers = {
            setTimeout: ports.timers?.setTimeout ?? ((cb, ms) => setTimeout(cb, ms)),
            clearTimeout: ports.timers?.clearTimeout ?? (id => clearTimeout(id)),
            setInterval: ports.timers?.setInterval ?? ((cb, ms) => setInterval(cb, ms)),
            clearInterval: ports.timers?.clearInterval ?? (id => clearInterval(id)),
            now: ports.timers?.now ?? (() => Date.now()),
        };
        this.memory = new PlaybackPositionMemory({
            storage: ports.storage,
            maxEntries: this.options.maxSavedPositions,
            now: this.timers.now,
        });
        this.onStateChange = ports.onStateChange ?? (() => {});
        this.onOffsetChange = ports.onOffsetChange;
        this.onAutoResumeError = ports.onAutoResumeError;

        this.studyListeners = [
            ['timeupdate', this.handleTimeUpdate],
            ['seeking', this.handleSeeking],
            ['seeked', this.handleSeeked],
        ];
        this.playbackListeners = [
            ['play', this.handlePlay],
            ['pause', this.handlePause],
            ['ended', this.handleEnded],
            ['emptied', this.handleEmptied],
        ];
    }

    attachMedia(media: ActiveStudyMedia | null, mediaKey = ''): void {
        if (this.destroyed) return;
        if (this.media === media && this.activeMediaKey === mediaKey) return;
        this.detachMedia();
        this.media = media;
        this.activeMediaKey = media ? mediaKey : '';
        this.syncListeners();
        this.syncPositionSaveTimer();
        this.notify();
    }

    setCues(cues: readonly VideoSubtitleCue[]): void {
        if (this.destroyed) return;
        this.cues = cues
            .filter(cue => Number.isFinite(cue.startMs) && Number.isFinite(cue.durationMs) && cue.durationMs > 0)
            .slice()
            .sort((a, b) => a.startMs - b.startMs);
        this.trackedCueIndex = -1;
        this.lastCompletedCueIndex = -1;
        this.currentPass = 0;
        this.notify();
    }

    updateOptions(patch: Partial<ActiveStudyOptions>): void {
        if (this.destroyed) return;
        const next: ActiveStudyOptions = {
            ...this.options,
            ...patch,
            repeatCount: clampPositiveInt(patch.repeatCount ?? this.options.repeatCount, 1),
            repeatsBeforeShowingSubtitles: clampPositiveInt(
                patch.repeatsBeforeShowingSubtitles ?? this.options.repeatsBeforeShowingSubtitles,
                0,
            ),
            subtitleOffsetMs: clampSubtitleOffsetMs(patch.subtitleOffsetMs ?? this.options.subtitleOffsetMs),
            offsetStepMs: clampPositiveInt(patch.offsetStepMs ?? this.options.offsetStepMs, 1),
            maxSavedPositions: clampPositiveInt(patch.maxSavedPositions ?? this.options.maxSavedPositions, 1),
        };
        const offsetChanged = next.subtitleOffsetMs !== this.options.subtitleOffsetMs;
        if (!next.autoPauseEnabled || patch.autoPausePlan !== undefined) {
            this.cancelAutoResume(false);
        }
        this.options = next;
        this.syncListeners();
        this.syncPositionSaveTimer();
        if (offsetChanged) this.onOffsetChange?.(this.options.subtitleOffsetMs);
        this.notify();
    }

    stepSubtitleOffset(direction: -1 | 1): number {
        return this.setSubtitleOffsetMs(this.options.subtitleOffsetMs + direction * this.options.offsetStepMs);
    }

    setSubtitleOffsetMs(offsetMs: number): number {
        const clamped = clampSubtitleOffsetMs(offsetMs);
        if (clamped !== this.options.subtitleOffsetMs && !this.destroyed) {
            this.options = {...this.options, subtitleOffsetMs: clamped};
            this.onOffsetChange?.(clamped);
            this.notify();
        }
        return this.options.subtitleOffsetMs;
    }

    getSubtitleOffsetMs(): number {
        return this.options.subtitleOffsetMs;
    }

    shouldHideSubtitles(): boolean {
        return this.options.repeatsBeforeShowingSubtitles > 0
            && this.currentPass < this.options.repeatsBeforeShowingSubtitles;
    }

    getSavedPositionMs(mediaKey = this.activeMediaKey): number | null {
        return this.memory.get(mediaKey);
    }

    restoreSavedPosition(mediaKey = this.activeMediaKey): number | null {
        if (this.destroyed || !this.media || !mediaKey) return null;
        const savedMs = this.memory.get(mediaKey);
        if (savedMs === null) return null;
        const durationMs = this.readDurationMs();
        if (!shouldRememberPlaybackPosition(savedMs, durationMs)) {
            this.memory.remove(mediaKey);
            return null;
        }
        if (!this.performOwnSeek(savedMs)) return null;
        return savedMs;
    }

    cancelAutoResume(shouldNotify = true): void {
        const hadState = this.autoPaused || this.autoResumeTimer !== null;
        if (this.autoResumeTimer !== null) {
            this.timers.clearTimeout(this.autoResumeTimer);
            this.autoResumeTimer = null;
        }
        this.autoPaused = false;
        if (shouldNotify && hadState) this.notify();
    }

    getState(): ActiveStudyState {
        return {
            autoPaused: this.autoPaused,
            autoResumePending: this.autoResumeTimer !== null,
            currentCueIndex: this.trackedCueIndex,
            currentPass: this.currentPass,
            repeatCount: this.options.repeatCount,
            subtitlesHidden: this.shouldHideSubtitles(),
            condensedMode: this.options.condensedMode,
            subtitleOffsetMs: this.options.subtitleOffsetMs,
            activeMediaKey: this.activeMediaKey,
        };
    }

    destroy(): void {
        if (this.destroyed) return;
        this.destroyed = true;
        this.detachMedia();
        this.cues = [];
    }

    private hasActiveStudyMode(): boolean {
        return this.options.autoPauseEnabled
            || this.options.repeatCount > 1
            || this.options.repeatsBeforeShowingSubtitles > 0
            || this.options.condensedMode;
    }

    private isDocumentHidden(): boolean {
        return typeof document !== 'undefined' && document.visibilityState === 'hidden';
    }

    private stopPositionSaveTimer(): void {
        if (this.positionSaveInterval !== null) {
            this.timers.clearInterval(this.positionSaveInterval);
            this.positionSaveInterval = null;
        }
    }

    private syncPositionSaveTimer(): void {
        const shouldRun = !this.destroyed && Boolean(this.media) && Boolean(this.activeMediaKey)
            && !this.media!.paused && !this.media!.ended && !this.isDocumentHidden();
        if (shouldRun && this.positionSaveInterval === null) {
            this.positionSaveInterval = this.timers.setInterval(
                this.saveCurrentPosition,
                PLAYBACK_POSITION_SAVE_INTERVAL_MS,
            );
        } else if (!shouldRun) {
            this.stopPositionSaveTimer();
        }
    }

    private setListenerGroup(
        media: ActiveStudyMedia,
        group: Array<[string, () => void]>,
        bound: boolean,
        want: boolean,
    ): boolean {
        if (want && !bound) {
            group.forEach(([name, listener]) => media.addEventListener(name, listener));
            return true;
        }
        if (!want && bound) {
            group.forEach(([name, listener]) => media.removeEventListener(name, listener));
            return false;
        }
        return bound;
    }

    private syncListeners(): void {
        const media = this.media;
        const active = !this.destroyed && Boolean(media);
        const wantPlayback = active && (this.hasActiveStudyMode() || Boolean(this.activeMediaKey));
        const wantStudy = active && this.hasActiveStudyMode() && !this.isDocumentHidden();
        if (media) {
            this.playbackListenersBound = this.setListenerGroup(media, this.playbackListeners, this.playbackListenersBound, wantPlayback);
            this.studyListenersBound = this.setListenerGroup(media, this.studyListeners, this.studyListenersBound, wantStudy);
        }
        if (typeof document !== 'undefined') {
            if (wantPlayback && !this.visibilityListenerBound) {
                document.addEventListener('visibilitychange', this.handleVisibilityChange);
                this.visibilityListenerBound = true;
            } else if (!wantPlayback && this.visibilityListenerBound) {
                document.removeEventListener('visibilitychange', this.handleVisibilityChange);
                this.visibilityListenerBound = false;
            }
        }
    }

    private detachMedia(): void {
        this.cancelAutoResume(false);
        this.stopPositionSaveTimer();
        if (this.media) {
            this.playbackListenersBound = this.setListenerGroup(this.media, this.playbackListeners, this.playbackListenersBound, false);
            this.studyListenersBound = this.setListenerGroup(this.media, this.studyListeners, this.studyListenersBound, false);
            this.media = null;
        }
        if (this.visibilityListenerBound && typeof document !== 'undefined') {
            document.removeEventListener('visibilitychange', this.handleVisibilityChange);
            this.visibilityListenerBound = false;
        }
        this.activeMediaKey = '';
        this.trackedCueIndex = -1;
        this.lastCompletedCueIndex = -1;
        this.currentPass = 0;
        this.expectedSeekMs = null;
        this.internalPause = false;
    }

    private handleVisibilityChange = (): void => {
        this.syncListeners();
        this.syncPositionSaveTimer();
    };

    private notify(): void {
        this.onStateChange(this.getState());
    }

    private readDurationMs(): number | undefined {
        const duration = this.media!.duration;
        return typeof duration === 'number' && Number.isFinite(duration) && duration > 0 ? duration * 1000 : undefined;
    }

    private seekToleranceMs(): number {
        const rate = this.media!.playbackRate ?? 1;
        const safeRate = Number.isFinite(rate) && rate > 0 ? rate : 1;
        return Math.max(150, Math.round(75 * Math.max(1, safeRate)));
    }

    private performOwnSeek(targetMs: number): boolean {
        const media = this.media!;
        this.expectedSeekMs = targetMs;
        try {
            media.currentTime = targetMs / 1000;
            return true;
        } catch {
            this.expectedSeekMs = null;
            return false;
        }
    }

    private saveCurrentPosition = (): void => {
        if (!this.activeMediaKey) return;
        const positionMs = this.media!.currentTime * 1000;
        this.memory.save(this.activeMediaKey, positionMs, this.readDurationMs());
    };

    private handleTimeUpdate = (): void => {
        const media = this.media!;
        if (media.paused || media.seeking || this.autoPaused) return;
        if (this.cues.length === 0) return;

        const currentMs = media.currentTime * 1000;
        if (!Number.isFinite(currentMs)) return;

        const offset = this.options.subtitleOffsetMs;
        const hintIndex = this.trackedCueIndex >= 0 ? this.trackedCueIndex : this.lastCompletedCueIndex;
        const activeIndex = findCueIndexAtTime(this.cues, currentMs, offset, hintIndex);

        if (this.trackedCueIndex >= 0 && this.trackedCueIndex < this.cues.length) {
            const tracked = this.cues[this.trackedCueIndex];
            const trackedStart = tracked.startMs + offset;
            const trackedEnd = trackedStart + tracked.durationMs;

            if (currentMs >= trackedEnd - CUE_END_EPSILON_MS) {
                if (this.currentPass + 1 < this.options.repeatCount) {
                    this.currentPass += 1;
                    this.performOwnSeek(Math.max(0, trackedStart));
                    this.notify();
                    return;
                }
                const finishedIndex = this.trackedCueIndex;
                this.trackedCueIndex = -1;
                this.lastCompletedCueIndex = finishedIndex;
                this.currentPass = 0;

                if (this.options.autoPauseEnabled) {
                    this.triggerAutoPause(tracked.text);
                    return;
                }
                this.notify();
            }
        }

        if (activeIndex >= 0 && activeIndex !== this.trackedCueIndex && activeIndex !== this.lastCompletedCueIndex) {
            this.trackedCueIndex = activeIndex;
            this.lastCompletedCueIndex = -1;
            this.currentPass = 0;
            this.notify();
            return;
        }

        if (activeIndex === -1 && this.options.condensedMode) {
            const skipTarget = findSilenceSkipTargetMs(
                this.cues,
                currentMs,
                offset,
                this.options.minimumSkipIntervalMs,
                this.options.leadInPaddingMs,
            );
            if (skipTarget !== null) {
                this.performOwnSeek(skipTarget);
            }
        }
    };

    private triggerAutoPause(cueText: string): void {
        const media = this.media!;
        this.cancelAutoResume(false);
        this.autoPaused = true;
        this.internalPause = true;
        try {
            media.pause();
        } finally {
            this.internalPause = false;
        }

        const resumeMs = computeAutoPauseResumeMs(this.options.autoPausePlan, cueText);
        if (resumeMs !== null) {
            this.autoResumeTimer = this.timers.setTimeout(() => {
                this.autoResumeTimer = null;
                if (this.destroyed || this.media !== media) return;
                this.autoPaused = false;
                this.notify();
                void Promise.resolve(media.play()).catch(error => {
                    this.onAutoResumeError?.(error);
                });
            }, resumeMs);
        }
        this.notify();
    }

    private handleSeeking = (): void => {
        const currentMs = this.media!.currentTime * 1000;
        if (this.expectedSeekMs !== null && Math.abs(currentMs - this.expectedSeekMs) <= this.seekToleranceMs()) {
            return;
        }
        this.expectedSeekMs = null;
        this.trackedCueIndex = -1;
        this.lastCompletedCueIndex = -1;
        this.currentPass = 0;
        this.cancelAutoResume(false);
        this.notify();
    };

    private handleSeeked = (): void => {
        this.expectedSeekMs = null;
    };

    private handlePlay = (): void => {
        this.cancelAutoResume(true);
        this.syncPositionSaveTimer();
    };

    private handlePause = (): void => {
        if (this.internalPause) return;
        this.cancelAutoResume(true);
        this.syncPositionSaveTimer();
        this.saveCurrentPosition();
    };

    private handleEnded = (): void => {
        this.cancelAutoResume(true);
        this.syncPositionSaveTimer();
        this.saveCurrentPosition();
    };

    private handleEmptied = (): void => {
        this.trackedCueIndex = -1;
        this.lastCompletedCueIndex = -1;
        this.currentPass = 0;
        this.expectedSeekMs = null;
        this.cancelAutoResume(true);
    };
}
