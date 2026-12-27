import {afterEach, describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';
import {
    createPlatformCaptionObserver,
    createPlatformCaptionOwnership,
    createPlatformCaptionScheduler,
    formatTrackCues,
    isIgnoredPlatformMutationNode,
    isOwnedPlatformMutationNode,
    PLATFORM_MEETING_POLL_MS,
    queryLightThenDeep,
    setStyleIfChanged,
    trackTextAt,
} from '@/src/features/video-subtitle/content/platformCaptionLifecycle';

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

function createDom(html = '<html><body></body></html>') {
    const {document, window} = parseHTML(html);
    vi.stubGlobal('Node', window.Node);
    vi.stubGlobal('Element', window.Element);
    vi.stubGlobal('HTMLElement', window.HTMLElement);
    return {document: document as unknown as Document, window: window as unknown as Window};
}

describe('platformCaptionLifecycle', () => {
    it('filters owned FluentRead nodes (including text descendants) and safe-area probe spans', () => {
        const {document} = createDom(`
            <div id="fluent-read-platform-captions"><span>inner</span></div>
            <div data-fr-page-notice-host="true">notice</div>
            <span aria-hidden="true" style="padding-top: env(safe-area-inset-top, 0px)"></span>
            <div id="host-content">plain</div>
        `);
        const owned = document.getElementById('fluent-read-platform-captions')!;
        const text = owned.querySelector('span')!.firstChild!;
        const notice = document.querySelector('[data-fr-page-notice-host]')!;
        const probe = document.querySelector('span[aria-hidden="true"]')!;
        const plain = document.getElementById('host-content')!;

        expect(isOwnedPlatformMutationNode(owned)).toBe(true);
        expect(isOwnedPlatformMutationNode(text)).toBe(true);
        expect(isOwnedPlatformMutationNode(notice)).toBe(true);
        expect(isOwnedPlatformMutationNode(plain)).toBe(false);
        expect(isIgnoredPlatformMutationNode(probe)).toBe(true);
        expect(isIgnoredPlatformMutationNode(plain)).toBe(false);
    });

    it('scopes characterData observation to active roots and skips unrelated structural churn when timeline is ready', () => {
        const {document} = createDom(`
            <div id="player"><video></video><span class="caption">hi</span></div>
            <div id="chat"></div>
            <div id="owned" data-fluent-read-owned="true"></div>
        `);
        const observers: Array<{
            cb: MutationCallback;
            observe: ReturnType<typeof vi.fn>;
            disconnect: ReturnType<typeof vi.fn>;
        }> = [];
        vi.stubGlobal('MutationObserver', class {
            observe = vi.fn();
            disconnect = vi.fn();
            constructor(cb: MutationCallback) { observers.push({cb, observe: this.observe, disconnect: this.disconnect}); }
        });

        let hasVideo = false;
        let hasTimeline = false;
        const onRelevantMutation = vi.fn();
        const observer = createPlatformCaptionObserver({
            document,
            captionSelector: '.caption',
            isMeeting: false,
            hasConnectedVideo: () => hasVideo,
            hasCompleteTimeline: () => hasTimeline,
            onRelevantMutation,
        });

        const [rootObs, scopeObs] = observers;
        expect(rootObs.observe).toHaveBeenCalledWith(document.documentElement, {childList: true, subtree: true});
        expect(scopeObs.observe).not.toHaveBeenCalled();

        const player = document.getElementById('player')!;
        const chat = document.getElementById('chat')!;
        const owned = document.getElementById('owned')!;

        // Updates scope only when roots/flags change
        observer.updateScope([player], true);
        expect(scopeObs.observe).toHaveBeenCalledTimes(1);
        expect(scopeObs.observe).toHaveBeenCalledWith(player, {childList: true, subtree: true, characterData: true});
        observer.updateScope([player], true);
        expect(scopeObs.observe).toHaveBeenCalledTimes(1);
        observer.updateScope([], false);
        expect(scopeObs.disconnect).toHaveBeenCalledTimes(2);

        // When video + timeline are ready, unrelated childList / owned / text nodes are ignored
        hasVideo = true;
        hasTimeline = true;
        const noise = document.createElement('div');
        const textNode = document.createTextNode('chat text');
        const probe = document.createElement('span');
        probe.setAttribute('aria-hidden', 'true');
        probe.setAttribute('style', 'padding-top:env(safe-area-inset-top,0px)');
        rootObs.cb([
            {type: 'childList', target: owned, addedNodes: [noise], removedNodes: []},
            {type: 'childList', target: chat, addedNodes: [owned], removedNodes: []},
            {type: 'childList', target: chat, addedNodes: [probe, noise, textNode], removedNodes: []},
        ] as unknown as MutationRecord[], {} as MutationObserver);
        expect(onRelevantMutation).not.toHaveBeenCalled();

        // Video or caption insertion still wakes structural discovery
        const newCaption = document.createElement('span');
        newCaption.className = 'caption';
        rootObs.cb([
            {type: 'childList', target: chat, addedNodes: [newCaption], removedNodes: []},
        ] as unknown as MutationRecord[], {} as MutationObserver);
        expect(onRelevantMutation).toHaveBeenCalledTimes(1);

        // Before timeline is ready, non-ignored mutations pass through (e.g. dynamic UI/controls)
        hasTimeline = false;
        rootObs.cb([
            {type: 'attributes', target: chat, addedNodes: [], removedNodes: []},
        ] as unknown as MutationRecord[], {} as MutationObserver);
        expect(onRelevantMutation).toHaveBeenCalledTimes(2);

        // Scope observer ignores owned mutations and forwards caption changes
        scopeObs.cb([{type: 'characterData', target: owned, addedNodes: [], removedNodes: []}] as unknown as MutationRecord[], {} as MutationObserver);
        expect(onRelevantMutation).toHaveBeenCalledTimes(2);
        scopeObs.cb([{type: 'characterData', target: player.querySelector('.caption')!, addedNodes: [], removedNodes: []}] as unknown as MutationRecord[], {} as MutationObserver);
        expect(onRelevantMutation).toHaveBeenCalledTimes(3);

        // Destroy disconnects both observers and silences subsequent callbacks / updates
        observer.destroy();
        observer.destroy();
        observer.updateScope([player], true);
        rootObs.cb([{type: 'childList', target: chat, addedNodes: [newCaption], removedNodes: []}] as unknown as MutationRecord[], {} as MutationObserver);
        scopeObs.cb([{type: 'characterData', target: player, addedNodes: [], removedNodes: []}] as unknown as MutationRecord[], {} as MutationObserver);
        expect(onRelevantMutation).toHaveBeenCalledTimes(3);
    });

    it('uses captionClock when rVFC/rAF exist and falls back to visible-only interval for meeting or no-rAF pages', () => {
        vi.useFakeTimers();
        const {document, window} = createDom();
        const onVideoTick = vi.fn();
        const onMeetingTick = vi.fn();
        const frames: FrameRequestCallback[] = [];
        const cancelFrame = vi.fn();
        Object.assign(window, {
            requestAnimationFrame: vi.fn((cb: FrameRequestCallback) => { frames.push(cb); return 11; }),
            cancelAnimationFrame: cancelFrame,
        });
        const video = {paused: false, ended: false, isConnected: true} as unknown as HTMLVideoElement;

        const scheduler = createPlatformCaptionScheduler({
            window,
            document,
            isMeeting: false,
            isDisposed: () => false,
            isEnabled: () => true,
            getVideo: () => video,
            onVideoTick,
            onMeetingTick,
        });
        scheduler.start();
        expect(frames).toHaveLength(1);
        vi.advanceTimersByTime(1000);
        expect(onMeetingTick).not.toHaveBeenCalled();
        frames.shift()?.(0);
        expect(onVideoTick).toHaveBeenCalledWith(video);
        scheduler.stop();
        expect(cancelFrame).toHaveBeenCalledWith(11);
        frames.length = 0;

        // Hidden tab stops ticking immediately
        Object.defineProperty(document, 'visibilityState', {configurable: true, value: 'hidden'});
        scheduler.start();
        expect(frames).toHaveLength(0);

        // Meeting mode runs visible-only interval
        Object.defineProperty(document, 'visibilityState', {configurable: true, value: 'visible'});
        const meetingScheduler = createPlatformCaptionScheduler({
            window,
            document,
            isMeeting: true,
            isDisposed: () => false,
            isEnabled: () => true,
            getVideo: () => null,
            onVideoTick,
            onMeetingTick,
        });
        meetingScheduler.start();
        meetingScheduler.start(); // idempotent
        vi.advanceTimersByTime(PLATFORM_MEETING_POLL_MS * 2);
        expect(onMeetingTick).toHaveBeenCalledTimes(2);
        meetingScheduler.destroy();
        vi.advanceTimersByTime(PLATFORM_MEETING_POLL_MS * 2);
        expect(onMeetingTick).toHaveBeenCalledTimes(2);
    });

    it('handles track text formatting, style diff writes, deep query fallback, and reversible caption/track ownership', () => {
        const {document} = createDom(`
            <div id="owned" class="fluent-read-video-ui"><span class="item">skip</span></div>
            <div id="real"><span class="item">keep</span></div>
            <div id="empty"></div>
        `);
        expect(formatTrackCues([{text: '<b>Hi</b>'}, {text: ''} as unknown as VTTCue] as unknown as ArrayLike<TextTrackCue>)).toBe('Hi');
        expect(trackTextAt(null, 1)).toBe('');
        expect(trackTextAt({activeCues: [{text: 'Active'}], cues: []} as unknown as TextTrack, 1, 0)).toBe('Active');
        expect(trackTextAt({activeCues: [], cues: []} as unknown as TextTrack, 1, 0)).toBe('');
        expect(trackTextAt({activeCues: [], cues: [{startTime: 0, endTime: 2, text: 'Fallback'}]} as unknown as TextTrack, 1, 100)).toBe('Fallback');

        const deepSpy = vi.fn(() => []);
        expect(queryLightThenDeep(document, '.item', deepSpy)).toHaveLength(1);
        expect(deepSpy).not.toHaveBeenCalled();
        queryLightThenDeep(document.getElementById('empty')!, '.item', deepSpy);
        expect(deepSpy).toHaveBeenCalledTimes(1);

        const styleValues = new Map<string, {value: string; priority: string}>();
        const fakeStyle = {
            getPropertyValue: (k: string) => styleValues.get(k)?.value || '',
            getPropertyPriority: (k: string) => styleValues.get(k)?.priority || '',
            setProperty: vi.fn((k: string, value: string, priority = '') => { styleValues.set(k, {value, priority}); }),
            removeProperty: vi.fn((k: string) => { styleValues.delete(k); }),
        } as unknown as CSSStyleDeclaration;
        setStyleIfChanged(fakeStyle, 'visibility', 'visible', 'important');
        setStyleIfChanged(fakeStyle, 'visibility', 'visible', 'important');
        expect(fakeStyle.setProperty).toHaveBeenCalledTimes(1);

        const ownership = createPlatformCaptionOwnership();
        const fakeNode = {style: fakeStyle, isConnected: true} as unknown as HTMLElement;
        const detachedNode = {style: fakeStyle, isConnected: false} as unknown as HTMLElement;
        ownership.hideNodes([fakeNode, detachedNode]);
        expect(styleValues.get('visibility')).toEqual({value: 'hidden', priority: 'important'});
        ownership.restoreCaptions();
        expect(styleValues.get('visibility')).toEqual({value: 'visible', priority: 'important'});

        // No prior value removes property cleanly
        styleValues.clear();
        ownership.hideNodes([fakeNode]);
        ownership.restoreCaptions();
        expect(fakeStyle.removeProperty).toHaveBeenCalledWith('visibility');

        // Track mode ownership restores original mode and tolerates read-only tracks
        const track = {mode: 'showing'} as TextTrack;
        ownership.setTrackMode(track, 'hidden');
        ownership.setTrackMode(track, 'hidden');
        expect(track.mode).toBe('hidden');
        track.mode = 'disabled'; // external change drops ownership
        ownership.setTrackMode(track, 'hidden');
        ownership.restoreTrackMode(track);
        expect(track.mode).toBe('disabled');
        ownership.restoreTrackMode(track); // no-op when unowned

        const readOnlyTrack = {};
        Object.defineProperty(readOnlyTrack, 'mode', {
            get: () => 'showing',
            set: () => { throw new Error('readonly'); },
        });
        ownership.setTrackMode(readOnlyTrack as TextTrack, 'hidden');
        const throwOnRestore = {
            _mode: 'showing' as TextTrackMode,
            throwNext: false,
            get mode() { return this._mode; },
            set mode(value: TextTrackMode) {
                if (this.throwNext) throw new Error('locked');
                this._mode = value;
            },
        };
        ownership.setTrackMode(throwOnRestore as unknown as TextTrack, 'hidden');
        throwOnRestore.throwNext = true;
        ownership.restoreCaptions();
    });
});
