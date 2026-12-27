import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    ActiveStudyController,
    PLAYBACK_POSITION_SAVE_INTERVAL_MS,
    PLAYBACK_POSITION_STORAGE_KEY,
    PlaybackPositionMemory,
    clampSubtitleOffsetMs,
    computeAutoPauseResumeMs,
    countReadableSubtitleChars,
    findCueIndexAtTime,
    findSilenceSkipTargetMs,
    removePlaybackPositionLru,
    shouldRememberPlaybackPosition,
    upsertPlaybackPositionLru,
    type PlaybackPositionStorage,
} from '@/src/features/video-subtitle/content/activeStudyController';
import type {VideoSubtitleCue} from '@/src/features/video-subtitle/content/youtubeSubtitleData';

class FakeMedia extends EventTarget {
    private _currentTime = 0;
    paused = false;
    seeking = false;
    ended = false;
    isConnected = true;
    playbackRate: number | undefined = 1;
    duration: number | undefined = 300;
    failSeek = false;
    failPlay = false;

    get currentTime(): number {
        return this._currentTime;
    }

    set currentTime(value: number) {
        if (this.failSeek) throw new Error('seek failed');
        this._currentTime = value;
    }

    play = vi.fn(async () => {
        if (this.failPlay) throw new Error('play blocked');
        this.paused = false;
        this.ended = false;
        this.dispatchEvent(new Event('play'));
    });

    pause = vi.fn(() => {
        this.paused = true;
        this.dispatchEvent(new Event('pause'));
    });
}

function createMemoryStorage(): PlaybackPositionStorage & {map: Map<string, string>} {
    const map = new Map<string, string>();
    return {
        map,
        getItem: key => map.get(key) ?? null,
        setItem: (key, value) => { map.set(key, value); },
    };
}

const sampleCues: VideoSubtitleCue[] = [
    {startMs: 1_000, durationMs: 2_000, text: 'Hello world!'},
    {startMs: 8_000, durationMs: 2_000, text: 'Second cue text.'},
    {startMs: 11_000, durationMs: 1_500, text: 'Third cue.'},
];

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('activeStudyController pure helpers', () => {
    it('counts readable characters and computes auto-pause durations for all 3 modes', () => {
        expect(countReadableSubtitleChars('Hello, world! 123')).toBe(13);
        expect(countReadableSubtitleChars('   ...?! ')).toBe(0);

        expect(computeAutoPauseResumeMs({mode: 'manual'}, 'Hello')).toBeNull();
        expect(computeAutoPauseResumeMs({mode: 'fixed', fixedDurationMs: 1200}, 'Hello')).toBe(1200);
        expect(computeAutoPauseResumeMs({mode: 'fixed', fixedDurationMs: 1200, delayMs: 300}, 'Hello')).toBe(1500);
        expect(computeAutoPauseResumeMs({mode: 'fixed', fixedDurationMs: -100, delayMs: -50}, 'Hello')).toBe(0);

        // subtitleLength clamped between min and max
        expect(computeAutoPauseResumeMs(
            {mode: 'subtitleLength', msPerChar: 100, minDurationMs: 800, maxDurationMs: 3000},
            'Hi!',
        )).toBe(800);
        expect(computeAutoPauseResumeMs(
            {mode: 'subtitleLength', msPerChar: 100, minDurationMs: 800, maxDurationMs: 3000, delayMs: 200},
            'Hello world!',
        )).toBe(1200);
        expect(computeAutoPauseResumeMs(
            {mode: 'subtitleLength', msPerChar: 200, minDurationMs: 800, maxDurationMs: 2500},
            'A very long subtitle sentence with many readable characters',
        )).toBe(2500);
        // maxDurationMs === 0 means no upper clamp
        expect(computeAutoPauseResumeMs(
            {mode: 'subtitleLength', msPerChar: 100, minDurationMs: 0, maxDurationMs: 0},
            'ABCDEFGHIJ',
        )).toBe(1000);
        // non-positive / NaN fallbacks
        expect(computeAutoPauseResumeMs(
            {mode: 'subtitleLength', msPerChar: Number.NaN, minDurationMs: -1, maxDurationMs: -1},
            'ABC',
        )).toBe(0);
    });

    it('clamps subtitle offsets, locates cues, and calculates silence-skip targets', () => {
        expect(clampSubtitleOffsetMs(Number.NaN)).toBe(0);
        expect(clampSubtitleOffsetMs(-99_999)).toBe(-30_000);
        expect(clampSubtitleOffsetMs(99_999)).toBe(30_000);
        expect(clampSubtitleOffsetMs(150.6)).toBe(151);

        expect(findCueIndexAtTime([], 1500)).toBe(-1);
        expect(findCueIndexAtTime(sampleCues, Number.NaN)).toBe(-1);
        expect(findCueIndexAtTime(sampleCues, 1500)).toBe(0);
        expect(findCueIndexAtTime(sampleCues, 5000)).toBe(-1);
        expect(findCueIndexAtTime(sampleCues, 1500, 1000)).toBe(-1);
        expect(findCueIndexAtTime(sampleCues, 2500, 1000)).toBe(0);
        // O(1) hint fast-path (current cue, next cue, last-cue miss -> binary search fallback)
        expect(findCueIndexAtTime(sampleCues, 1800, 0, 0)).toBe(0);
        expect(findCueIndexAtTime(sampleCues, 8500, 0, 0)).toBe(1);
        expect(findCueIndexAtTime(sampleCues, 1500, 0, 2)).toBe(0);

        // silence skip
        expect(findSilenceSkipTargetMs([], 1000)).toBeNull();
        expect(findSilenceSkipTargetMs(sampleCues, Number.NaN)).toBeNull();
        expect(findSilenceSkipTargetMs(sampleCues, 0)).toBeNull(); // before first cue, gap < 1500ms
        expect(findSilenceSkipTargetMs(sampleCues, 1500)).toBeNull(); // inside cue 0
        expect(findSilenceSkipTargetMs(sampleCues, 3500)).toBe(7750); // gap 4500ms >= 1500ms, lead-in 250ms
        expect(findSilenceSkipTargetMs(sampleCues, 7000)).toBeNull(); // gap 1000ms < 1500ms
        expect(findSilenceSkipTargetMs(sampleCues, 3500, 0, 1500, 5000)).toBeNull(); // huge lead-in prevents advance
        expect(findSilenceSkipTargetMs(sampleCues, 15_000)).toBeNull(); // after last cue
    });

    it('enforces playback position thresholds and bounded LRU operations', () => {
        expect(shouldRememberPlaybackPosition(Number.NaN, 100_000)).toBe(false);
        expect(shouldRememberPlaybackPosition(29_999, 100_000)).toBe(false);
        expect(shouldRememberPlaybackPosition(30_000, 100_000)).toBe(true);
        expect(shouldRememberPlaybackPosition(95_000, 100_000)).toBe(true);
        expect(shouldRememberPlaybackPosition(95_001, 100_000)).toBe(false);
        expect(shouldRememberPlaybackPosition(40_000, undefined)).toBe(true);
        expect(shouldRememberPlaybackPosition(40_000, 0)).toBe(true);

        let entries = upsertPlaybackPositionLru([], 'a', 40_000, 2, 100);
        entries = upsertPlaybackPositionLru(entries, 'b', 50_000, 2, 200);
        entries = upsertPlaybackPositionLru(entries, 'a', 60_000, 2, 300);
        expect(entries.map(e => e.key)).toEqual(['a', 'b']);
        entries = upsertPlaybackPositionLru(entries, 'c', 70_000, 2, 400);
        expect(entries.map(e => e.key)).toEqual(['c', 'a']);
        entries = removePlaybackPositionLru(entries, 'a');
        expect(entries.map(e => e.key)).toEqual(['c']);
    });

    it('handles PlaybackPositionMemory storage edge cases and fallbacks cleanly', () => {
        const storage = createMemoryStorage();
        const memory = new PlaybackPositionMemory({storage, maxEntries: 2, now: () => 1234});
        expect(memory.get('')).toBeNull();
        expect(memory.get('missing')).toBeNull();
        expect(memory.save('', 40_000, 100_000)).toBe(false);
        expect(memory.save('v1', 45_000, 100_000)).toBe(true);
        expect(memory.get('v1')).toBe(45_000);
        // below 30s removes entry
        expect(memory.save('v1', 10_000, 100_000)).toBe(false);
        expect(memory.get('v1')).toBeNull();
        memory.remove('');

        // non-array JSON and malformed JSON
        storage.setItem(PLAYBACK_POSITION_STORAGE_KEY, '{"bad":true}');
        expect(memory.list()).toEqual([]);
        storage.setItem(PLAYBACK_POSITION_STORAGE_KEY, '{not-json');
        expect(memory.list()).toEqual([]);

        // throwing setItem falls back to memory
        const throwingStorage: PlaybackPositionStorage = {
            getItem: () => { throw new Error('blocked'); },
            setItem: () => { throw new Error('quota'); },
        };
        const fallbackMem = new PlaybackPositionMemory({storage: throwingStorage});
        expect(fallbackMem.save('v2', 40_000, 100_000)).toBe(true);
        expect(fallbackMem.list()).toHaveLength(1);

        // default window.localStorage present vs throwing vs absent
        vi.stubGlobal('window', {localStorage: createMemoryStorage()});
        const winMem = new PlaybackPositionMemory();
        expect(winMem.save('w1', 50_000, 200_000)).toBe(true);
        expect(winMem.get('w1')).toBe(50_000);

        const throwingWin = {};
        Object.defineProperty(throwingWin, 'localStorage', {get() { throw new Error('denied'); }});
        vi.stubGlobal('window', throwingWin);
        const noStorageMem = new PlaybackPositionMemory();
        expect(noStorageMem.save('m1', 55_000, 200_000)).toBe(true);
        expect(noStorageMem.get('m1')).toBe(55_000);
        noStorageMem.remove('m1');
        expect(noStorageMem.get('m1')).toBeNull();
    });
});

describe('ActiveStudyController runtime behaviors', () => {
    it('auto-pauses at cue end in manual, fixed, and subtitleLength modes and cancels on user seek/play/pause', async () => {
        vi.useFakeTimers();
        const media = new FakeMedia();
        const onAutoResumeError = vi.fn();
        const onStateChange = vi.fn();
        const controller = new ActiveStudyController(
            {autoPauseEnabled: true, autoPausePlan: {mode: 'manual'}, repeatCount: Number.NaN},
            {storage: createMemoryStorage(), onStateChange, onAutoResumeError},
        );
        controller.attachMedia(media, 'video-1');
        controller.attachMedia(media, 'video-1'); // idempotent
        controller.setCues(sampleCues);

        // Enter cue 0 then reach cue 0 end -> manual auto-pause
        media.currentTime = 1.5;
        media.dispatchEvent(new Event('timeupdate'));
        media.currentTime = 2.95;
        media.dispatchEvent(new Event('timeupdate'));
        expect(media.pause).toHaveBeenCalledTimes(1);
        expect(controller.getState().autoPaused).toBe(true);
        expect(controller.getState().autoResumePending).toBe(false);

        // User plays -> clears autoPaused
        await media.play();
        expect(controller.getState().autoPaused).toBe(false);

        // Switch to fixed auto-resume mode
        controller.updateOptions({autoPausePlan: {mode: 'fixed', fixedDurationMs: 1000}});
        media.currentTime = 8.5;
        media.dispatchEvent(new Event('timeupdate'));
        media.currentTime = 9.95;
        media.dispatchEvent(new Event('timeupdate'));
        expect(controller.getState().autoPaused).toBe(true);
        expect(controller.getState().autoResumePending).toBe(true);

        // User seeks while auto-resume pending -> cancels timer immediately
        media.currentTime = 11.2;
        media.dispatchEvent(new Event('seeking'));
        expect(controller.getState().autoPaused).toBe(false);
        expect(controller.getState().autoResumePending).toBe(false);
        vi.advanceTimersByTime(1500);
        expect(media.play).toHaveBeenCalledTimes(1); // not auto-resumed

        // Subtitle-length auto-resume triggers play and reports play rejection cleanly
        controller.updateOptions({
            autoPausePlan: {mode: 'subtitleLength', msPerChar: 100, minDurationMs: 500, maxDurationMs: 2000},
        });
        media.paused = false;
        media.currentTime = 11.3;
        media.dispatchEvent(new Event('timeupdate'));
        media.failPlay = true;
        media.currentTime = 12.45;
        media.dispatchEvent(new Event('timeupdate'));
        expect(controller.getState().autoResumePending).toBe(true);
        await vi.advanceTimersByTimeAsync(900);
        expect(onAutoResumeError).toHaveBeenCalledTimes(1);

        // Disabling auto-pause cancels pending timer
        media.failPlay = false;
        media.paused = false;
        media.currentTime = 1.5;
        media.dispatchEvent(new Event('timeupdate'));
        media.currentTime = 2.95;
        media.dispatchEvent(new Event('timeupdate'));
        expect(controller.getState().autoResumePending).toBe(true);
        controller.updateOptions({autoPauseEnabled: false});
        expect(controller.getState().autoResumePending).toBe(false);

        controller.destroy();
    });

    it('supports cue repeat and blind-first listening reveal', () => {
        const media = new FakeMedia();
        media.playbackRate = 2;
        const controller = new ActiveStudyController(
            {repeatCount: 3, repeatsBeforeShowingSubtitles: 2},
            {storage: createMemoryStorage()},
        );
        controller.attachMedia(media);
        controller.setCues(sampleCues);

        // Pass 0 (blind)
        media.currentTime = 1.2;
        media.dispatchEvent(new Event('timeupdate'));
        expect(controller.shouldHideSubtitles()).toBe(true);
        expect(controller.getState().currentPass).toBe(0);

        // Reach end of pass 0 -> seeks back to 1.0s, still blind on pass 1
        media.currentTime = 2.95;
        media.dispatchEvent(new Event('timeupdate'));
        expect(media.currentTime).toBe(1);
        expect(controller.getState().currentPass).toBe(1);
        expect(controller.shouldHideSubtitles()).toBe(true);

        // Own seeking event within tolerance preserves pass state
        media.dispatchEvent(new Event('seeking'));
        expect(controller.getState().currentPass).toBe(1);
        media.dispatchEvent(new Event('seeked'));

        // Reach end of pass 1 -> seeks back to 1.0s, subtitles revealed on pass 2!
        media.currentTime = 2.95;
        media.dispatchEvent(new Event('timeupdate'));
        expect(media.currentTime).toBe(1);
        expect(controller.getState().currentPass).toBe(2);
        expect(controller.shouldHideSubtitles()).toBe(false);

        // Reach end of final pass 2 -> does NOT seek back, resets pass to 0
        media.currentTime = 2.95;
        media.dispatchEvent(new Event('timeupdate'));
        expect(media.currentTime).toBe(2.95);
        expect(controller.getState().currentPass).toBe(0);

        // PlaybackRate undefined fallback and emptied event
        media.playbackRate = undefined;
        media.dispatchEvent(new Event('seeking'));
        media.dispatchEvent(new Event('emptied'));
        controller.destroy();
    });

    it('skips silent gaps in condensed mode, adjusts ±100ms offset, and remembers/restores playback position', () => {
        vi.useFakeTimers();
        const media = new FakeMedia();
        const storage = createMemoryStorage();
        const onOffsetChange = vi.fn();
        const controller = new ActiveStudyController(
            {condensedMode: true, minimumSkipIntervalMs: 1500, leadInPaddingMs: 250},
            {storage, onOffsetChange},
        );
        controller.attachMedia(media, 'yt:abc123');
        controller.setCues(sampleCues);

        // Condensed skip across gap [3000..8000]
        media.currentTime = 3.5;
        media.dispatchEvent(new Event('timeupdate'));
        expect(media.currentTime).toBe(7.75);

        // Short gap [10000..11000] is NOT skipped
        media.currentTime = 10.2;
        media.dispatchEvent(new Event('timeupdate'));
        expect(media.currentTime).toBe(10.2);

        // ±100ms offset stepping
        expect(controller.stepSubtitleOffset(1)).toBe(100);
        expect(controller.stepSubtitleOffset(-1)).toBe(0);
        expect(controller.getSubtitleOffsetMs()).toBe(0);
        expect(controller.setSubtitleOffsetMs(0)).toBe(0); // unchanged
        expect(onOffsetChange).toHaveBeenCalledTimes(2);
        controller.updateOptions({subtitleOffsetMs: 200});
        expect(onOffsetChange).toHaveBeenCalledWith(200);

        // Periodic 10s save ignores <30s, saves >=30s
        media.currentTime = 20;
        vi.advanceTimersByTime(PLAYBACK_POSITION_SAVE_INTERVAL_MS);
        expect(controller.getSavedPositionMs()).toBeNull();

        media.currentTime = 65;
        vi.advanceTimersByTime(PLAYBACK_POSITION_SAVE_INTERVAL_MS);
        expect(controller.getSavedPositionMs()).toBe(65_000);

        // Pause saves immediately
        media.currentTime = 90;
        media.pause();
        expect(controller.getSavedPositionMs()).toBe(90_000);

        // Restore position seeks media
        media.currentTime = 0;
        expect(controller.restoreSavedPosition()).toBe(90_000);
        expect(media.currentTime).toBe(90);

        // Failed seek returns null
        media.failSeek = true;
        expect(controller.restoreSavedPosition()).toBeNull();
        media.failSeek = false;

        // Ended at >95% removes remembered position
        media.currentTime = 295;
        media.dispatchEvent(new Event('ended'));
        expect(controller.getSavedPositionMs()).toBeNull();

        // Saved position exceeding new shorter duration is cleared on restore
        storage.setItem(PLAYBACK_POSITION_STORAGE_KEY, JSON.stringify([{key: 'yt:abc123', positionMs: 290_000, updatedAt: 1}]));
        media.duration = 300;
        expect(controller.restoreSavedPosition()).toBeNull();
        expect(controller.getSavedPositionMs()).toBeNull();

        // Restore unknown key returns null; NaN duration & invalid playbackRate fallbacks; paused & mid-cue timeupdate guards
        expect(controller.restoreSavedPosition('yt:missing')).toBeNull();
        media.duration = Number.NaN;
        media.playbackRate = 0;
        media.currentTime = 50;
        media.pause();
        expect(controller.restoreSavedPosition()).toBe(50_000);
        media.dispatchEvent(new Event('seeking'));
        media.paused = true;
        media.dispatchEvent(new Event('timeupdate'));
        media.paused = false;
        media.currentTime = 1.5;
        media.dispatchEvent(new Event('timeupdate'));
        media.currentTime = 2.0;
        media.dispatchEvent(new Event('timeupdate'));

        // Edge guards: paused/seeking/NaN/empty cues, detach & destroy idempotency
        media.paused = false;
        media.currentTime = Number.NaN;
        media.dispatchEvent(new Event('timeupdate'));
        controller.setCues([]);
        media.currentTime = 5;
        media.dispatchEvent(new Event('timeupdate'));

        controller.attachMedia(media, ''); // no key -> saveCurrentPosition is noop
        media.pause();
        expect(controller.restoreSavedPosition('')).toBeNull();

        controller.attachMedia(null);
        expect(controller.restoreSavedPosition('yt:abc123')).toBeNull();

        controller.destroy();
        controller.destroy(); // idempotent
        controller.attachMedia(media, 'yt:abc123');
        controller.setCues(sampleCues);
        controller.updateOptions({condensedMode: false});
        expect(controller.setSubtitleOffsetMs(500)).toBe(200);
    });

    it('gates listeners and timers when idle, paused, or tab is hidden and wakes immediately', () => {
        vi.useFakeTimers();
        const fakeDoc = new EventTarget() as EventTarget & {visibilityState: string};
        fakeDoc.visibilityState = 'visible';
        vi.stubGlobal('document', fakeDoc);

        const media = new FakeMedia();
        const addSpy = vi.spyOn(media, 'addEventListener');
        const removeSpy = vi.spyOn(media, 'removeEventListener');
        const docAddSpy = vi.spyOn(fakeDoc, 'addEventListener');
        const docRemoveSpy = vi.spyOn(fakeDoc, 'removeEventListener');
        const setIntervalSpy = vi.fn((cb: () => void, ms: number) => setInterval(cb, ms));
        const clearIntervalSpy = vi.fn((id: ReturnType<typeof setInterval>) => clearInterval(id));

        const controller = new ActiveStudyController(
            {},
            {storage: createMemoryStorage(), timers: {setInterval: setIntervalSpy, clearInterval: clearIntervalSpy}},
        );

        // Fully idle (study mode disabled + empty mediaKey) -> zero listeners and zero interval
        controller.attachMedia(media, '');
        expect(addSpy).not.toHaveBeenCalled();
        expect(docAddSpy).not.toHaveBeenCalled();
        expect(setIntervalSpy).not.toHaveBeenCalled();

        // Paused with mediaKey -> playback/visibility listeners only, no save interval until play
        media.paused = true;
        controller.attachMedia(media, 'yt:paused-video');
        expect(setIntervalSpy).not.toHaveBeenCalled();
        expect(addSpy.mock.calls.map(call => call[0])).toEqual(['play', 'pause', 'ended', 'emptied']);
        expect(docAddSpy).toHaveBeenCalledWith('visibilitychange', expect.any(Function));

        // Play starts interval; pause stops it immediately
        media.paused = false;
        media.dispatchEvent(new Event('play'));
        expect(setIntervalSpy).toHaveBeenCalledTimes(1);
        media.paused = true;
        media.dispatchEvent(new Event('pause'));
        expect(clearIntervalSpy).toHaveBeenCalledTimes(1);

        // Enabling blind/study mode attaches study listeners; hiding tab detaches study listeners & stops interval
        media.paused = false;
        media.dispatchEvent(new Event('play'));
        expect(setIntervalSpy).toHaveBeenCalledTimes(2);
        addSpy.mockClear();
        removeSpy.mockClear();
        controller.updateOptions({repeatsBeforeShowingSubtitles: 1});
        expect(addSpy.mock.calls.map(call => call[0])).toEqual(['timeupdate', 'seeking', 'seeked']);

        fakeDoc.visibilityState = 'hidden';
        fakeDoc.dispatchEvent(new Event('visibilitychange'));
        expect(removeSpy.mock.calls.map(call => call[0])).toEqual(['timeupdate', 'seeking', 'seeked']);
        expect(clearIntervalSpy).toHaveBeenCalledTimes(2);

        // Returning visible wakes study listeners and save interval immediately
        addSpy.mockClear();
        fakeDoc.visibilityState = 'visible';
        fakeDoc.dispatchEvent(new Event('visibilitychange'));
        expect(addSpy.mock.calls.map(call => call[0])).toEqual(['timeupdate', 'seeking', 'seeked']);
        expect(setIntervalSpy).toHaveBeenCalledTimes(3);

        // Disabling study mode + destroying detaches everything cleanly
        controller.updateOptions({repeatsBeforeShowingSubtitles: 0});
        controller.destroy();
        expect(clearIntervalSpy).toHaveBeenCalledTimes(3);
        expect(docRemoveSpy).toHaveBeenCalledWith('visibilitychange', expect.any(Function));

        // Toggling study mode on then off with empty mediaKey removes visibilitychange immediately inside syncListeners
        const noKeyController = new ActiveStudyController({}, {storage: createMemoryStorage()});
        docAddSpy.mockClear();
        docRemoveSpy.mockClear();
        noKeyController.attachMedia(media, '');
        expect(docAddSpy).not.toHaveBeenCalled();
        noKeyController.updateOptions({autoPauseEnabled: true});
        expect(docAddSpy).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
        noKeyController.updateOptions({autoPauseEnabled: false});
        expect(docRemoveSpy).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
        noKeyController.destroy();
    });

    it('resets internalPause if media.pause throws and ignores late auto-resume timers after destroy or media swap', () => {
        const media = new FakeMedia();
        const pauseError = new Error('pause unsupported');
        media.pause.mockImplementationOnce(() => { throw pauseError; });
        const pendingCallbacks: Array<() => void> = [];
        const controller = new ActiveStudyController(
            {autoPauseEnabled: true, autoPausePlan: {mode: 'fixed', fixedDurationMs: 500}},
            {
                storage: createMemoryStorage(),
                timers: {
                    setTimeout: (cb) => {
                        pendingCallbacks.push(cb);
                        return pendingCallbacks.length as unknown as ReturnType<typeof setTimeout>;
                    },
                    clearTimeout: () => {},
                },
            },
        );
        const listeners = new Map<string, EventListener>();
        const origAdd = media.addEventListener.bind(media);
        vi.spyOn(media, 'addEventListener').mockImplementation((type, listener, options) => {
            if (typeof listener === 'function') listeners.set(type, listener);
            origAdd(type, listener, options);
        });
        controller.attachMedia(media, 'video-err');
        controller.setCues(sampleCues);

        // pause() throws -> internalPause MUST be reset in finally so subsequent pause event is NOT ignored
        media.currentTime = 1.5;
        media.dispatchEvent(new Event('timeupdate'));
        media.currentTime = 2.95;
        expect(() => listeners.get('timeupdate')!(new Event('timeupdate'))).toThrow(pauseError);
        expect(controller.getState().autoPaused).toBe(true);
        media.paused = true;
        media.dispatchEvent(new Event('pause'));
        expect(controller.getState().autoPaused).toBe(false);

        // Normal auto-pause schedules timer; swapping media makes callback stale
        media.paused = false;
        media.currentTime = 8.5;
        media.dispatchEvent(new Event('timeupdate'));
        media.currentTime = 9.95;
        media.dispatchEvent(new Event('timeupdate'));
        const staleSwapCallback = pendingCallbacks.pop()!;
        const nextMedia = new FakeMedia();
        controller.attachMedia(nextMedia, 'video-next');
        media.play.mockClear();
        staleSwapCallback();
        expect(media.play).not.toHaveBeenCalled();

        // Normal auto-pause on nextMedia; destroying makes callback stale
        controller.setCues(sampleCues);
        nextMedia.currentTime = 1.5;
        nextMedia.dispatchEvent(new Event('timeupdate'));
        nextMedia.currentTime = 2.95;
        nextMedia.dispatchEvent(new Event('timeupdate'));
        const staleDestroyCallback = pendingCallbacks.pop()!;
        controller.destroy();
        nextMedia.play.mockClear();
        staleDestroyCallback();
        expect(nextMedia.play).not.toHaveBeenCalled();
    });
});
