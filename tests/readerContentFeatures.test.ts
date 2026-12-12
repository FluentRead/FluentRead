import {afterEach, describe, expect, it, vi} from 'vitest';
import type {ContentScriptContext} from 'wxt/utils/content-script-context';
import {Config} from '@/src/core/config/model';
import {createReaderContentFeatures} from '@/src/app/content/readerFeatures';

const mocks = vi.hoisted(() => ({
    isAreaTranslatorMounted: vi.fn(),
    isFloatingBallAllowedOnPage: vi.fn(),
    isFullPageTranslationActive: vi.fn(),
    isImageTranslatorMounted: vi.fn(),
    isImageTranslatorNeeded: vi.fn(),
    isMangaReaderPage: vi.fn(),
    isTranslationProgressPanelMounted: vi.fn(),
    isWholePageTranslateBarMounted: vi.fn(),
    mountAreaTranslator: vi.fn(),
    mountFloatingBall: vi.fn(),
    mountImageTranslator: vi.fn(),
    mountMangaEntry: vi.fn(),
    mountSelectionTranslator: vi.fn(),
    mountTranslationProgressPanel: vi.fn(),
    mountWholePageTranslateBar: vi.fn(),
    setMangaPeekOriginal: vi.fn(),
    startAreaTranslationFromContextMenu: vi.fn(),
    subscribeFullPageTranslationProgress: vi.fn(),
    translateSelectionFromRange: vi.fn(),
    unmountAreaTranslator: vi.fn(),
    unmountFloatingBall: vi.fn(),
    unmountImageTranslator: vi.fn(),
    unmountMangaEntry: vi.fn(),
    unmountSelectionTranslator: vi.fn(),
    unmountTranslationProgressPanel: vi.fn(),
    unmountWholePageTranslateBar: vi.fn(),
    showPageNotice: vi.fn(),
}));
vi.mock('@/src/app/content/features', () => mocks);
vi.mock('@/src/features/page-notice/public', () => ({showPageNotice: mocks.showPageNotice}));
afterEach(() => {vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.resetAllMocks();});

describe('reading UI registry bindings', () => {
    const ctx = {} as ContentScriptContext;
    function preferences() {
        return Object.assign(new Config(), {
            on: true, disableFloatingBall: false, disableSelectionTranslator: false,
            selectionTranslatorMode: 'bilingual', selectionAreaEnabled: true,
            imageTranslationMangaEnabled: true, translationProgressPanelEnabled: true,
        });
    }

    it('keeps activation order, browser capability gates and lazy mount ownership on extensions', () => {
        const target = new EventTarget();
        const getElementById = vi.fn(() => ({}));
        vi.stubGlobal('window', {
            getSelection: () => ({toString: () => '', rangeCount: 0, getRangeAt: () => ({cloneRange: () => ({})})}),
        });
        vi.stubGlobal('document', Object.assign(target, {getElementById}));
        mocks.isFullPageTranslationActive.mockReturnValue(false);
        const unsubscribeProgress = vi.fn();
        mocks.subscribeFullPageTranslationProgress.mockReturnValue(unsubscribeProgress);

        const config = preferences();
        const features = createReaderContentFeatures(ctx, config);
        expect(features.map(({id, requiredCapability}) => [id, requiredCapability])).toEqual([
            ['floating-ball', undefined], ['selection-translator', undefined],
            ['selection-area-translator', 'areaTranslation'], ['image-translator', 'imageTranslation'],
            ['manga-entry', 'imageTranslation'], ['translation-progress-panel', undefined],
            ['whole-page-translate-bar', undefined],
        ]);
        const runtime = {ctx, signal: new AbortController().signal, isCurrent: () => true};
        features.forEach(feature => {feature.mount(runtime);});
        expect(mocks.mountFloatingBall).toHaveBeenCalledWith(ctx);
        // Extensions now lazily arm selection-translator & translation-progress-panel on idle tabs
        expect(mocks.mountSelectionTranslator).not.toHaveBeenCalled();
        expect(mocks.mountAreaTranslator).toHaveBeenCalledWith(ctx);
        expect(mocks.mountImageTranslator).toHaveBeenCalledWith();
        expect(mocks.mountMangaEntry).toHaveBeenCalledWith(ctx, {startAreaTranslation: mocks.startAreaTranslationFromContextMenu, onPeekOriginal: mocks.setMangaPeekOriginal});
        expect(mocks.mountTranslationProgressPanel).not.toHaveBeenCalled();
        expect(mocks.mountWholePageTranslateBar).toHaveBeenCalledWith(ctx);
        mocks.isAreaTranslatorMounted.mockReturnValue(true);
        mocks.isImageTranslatorMounted.mockReturnValue(true);
        mocks.isTranslationProgressPanelMounted.mockReturnValue(false);
        mocks.isWholePageTranslateBarMounted.mockReturnValue(true);
        expect(features.map(feature => feature.isMounted?.())).toEqual([true, true, true, true, undefined, true, true]);
        features.forEach(feature => {feature.unmount?.();});
        expect(unsubscribeProgress).toHaveBeenCalledOnce();
        for (const unmount of [mocks.unmountFloatingBall, mocks.unmountSelectionTranslator, mocks.unmountAreaTranslator,
            mocks.unmountImageTranslator, mocks.unmountMangaEntry, mocks.unmountTranslationProgressPanel, mocks.unmountWholePageTranslateBar]) {
            expect(unmount).toHaveBeenCalledOnce();
        }
        mocks.isTranslationProgressPanelMounted.mockReturnValue(true);
        expect(features.map(feature => feature.isMounted?.())).toEqual([true, true, true, true, undefined, true, true]);
        expect(getElementById.mock.calls).toEqual([
            ['fluent-read-floating-ball-container'],
            ['fluent-read-floating-ball-container'], ['fluent-read-selection-translator-container'],
        ]);
    });

    it('reads current config and page-specific guards whenever the registry reconciles', () => {
        const config = preferences();
        const features = createReaderContentFeatures(ctx, config);
        const enabled = () => features.map(feature => feature.isEnabled());
        mocks.isFloatingBallAllowedOnPage.mockReturnValue(true);
        mocks.isMangaReaderPage.mockReturnValue(true);
        mocks.isImageTranslatorNeeded.mockReturnValue(true);
        expect(enabled()).toEqual([true, true, true, true, true, true, true]);
        config.on = false;
        expect(enabled()).toEqual([false, false, false, true, false, false, false]);
        Object.assign(config, {
            on: true, disableFloatingBall: true, disableSelectionTranslator: true,
            selectionAreaEnabled: false, imageTranslationMangaEnabled: false, translationProgressPanelEnabled: false,
            wholePageTranslateBarVisibility: 'off',
        });
        mocks.isImageTranslatorNeeded.mockReturnValue(false);
        expect(enabled()).toEqual([false, false, false, false, false, false, false]);
        Object.assign(config, {
            disableFloatingBall: false, disableSelectionTranslator: false,
            selectionTranslatorMode: 'disabled', imageTranslationMangaEnabled: true,
        });
        mocks.isFloatingBallAllowedOnPage.mockReturnValue(false);
        mocks.isMangaReaderPage.mockReturnValue(false);
        expect(enabled()).toEqual([false, false, false, false, false, false, false]);
    });

    it('lazy-mounts selection-translator and translation-progress-panel in userscript until first demand', async () => {
        vi.stubEnv('BROWSER', 'userscript');
        const target = new EventTarget();
        let selectedText = '';
        let rangeCount = 1;
        const clonedRange = {cloned: true} as unknown as Range;
        const getElementById = vi.fn(() => null);
        vi.stubGlobal('window', {
            getSelection: () => ({
                toString: () => selectedText,
                rangeCount,
                getRangeAt: () => ({cloneRange: () => clonedRange}),
            }),
        });
        vi.stubGlobal('document', Object.assign(target, {getElementById}));
        mocks.isFullPageTranslationActive.mockReturnValue(false);
        const unsubscribeProgress = vi.fn();
        let progressListener: ((progress: {active: boolean}) => void) | undefined;
        mocks.subscribeFullPageTranslationProgress.mockImplementation((listener) => {
            progressListener = listener;
            return unsubscribeProgress;
        });

        const config = preferences();
        const features = createReaderContentFeatures(ctx, config);
        const selectionFeature = features.find((f) => f.id === 'selection-translator')!;
        const progressFeature = features.find((f) => f.id === 'translation-progress-panel')!;
        const runtime = {ctx, signal: new AbortController().signal, isCurrent: () => true};

        // Passive boot: arms triggers without mounting ShadowRoots
        selectionFeature.mount(runtime);
        selectionFeature.mount(runtime); // idempotent arm
        progressFeature.mount(runtime);
        progressFeature.mount(runtime); // idempotent arm
        expect(mocks.mountSelectionTranslator).not.toHaveBeenCalled();
        expect(mocks.mountTranslationProgressPanel).not.toHaveBeenCalled();
        expect(selectionFeature.isMounted?.()).toBe(true);
        expect(progressFeature.isMounted?.()).toBe(true);

        // Empty selection, zero-range selection, and inactive progress do not trigger mount
        target.dispatchEvent(new Event('mouseup'));
        selectedText = 'no range';
        rangeCount = 0;
        target.dispatchEvent(new Event('keyup'));
        selectedText = '';
        rangeCount = 1;
        progressListener?.({active: false});
        expect(mocks.mountSelectionTranslator).not.toHaveBeenCalled();
        expect(mocks.mountTranslationProgressPanel).not.toHaveBeenCalled();

        // First non-empty drag-select mounts selection-translator and translates the captured Range immediately
        selectedText = 'hello world';
        mocks.mountSelectionTranslator.mockResolvedValue(undefined);
        target.dispatchEvent(new Event('mouseup'));
        await vi.waitFor(() => expect(mocks.mountSelectionTranslator).toHaveBeenCalledWith(ctx));
        await Promise.resolve();
        expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(1);
        expect(mocks.translateSelectionFromRange).toHaveBeenCalledOnce();
        expect(mocks.translateSelectionFromRange).toHaveBeenCalledWith(clonedRange);

        // When selection clears before mount resolves, does not translate stale range
        selectionFeature.unmount?.();
        selectedText = '';
        selectionFeature.mount(runtime);
        let resolveLateMount!: () => void;
        mocks.mountSelectionTranslator.mockReturnValueOnce(new Promise<void>((r) => {resolveLateMount = r;}));
        selectedText = 'temp';
        target.dispatchEvent(new Event('keyup'));
        expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(2);
        selectedText = '';
        resolveLateMount();
        await Promise.resolve();
        expect(mocks.translateSelectionFromRange).toHaveBeenCalledTimes(1);

        // If text is already selected at mount time, mounts immediately
        selectedText = 'already selected';
        selectionFeature.mount(runtime);
        expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(3);

        // pointerup also triggers lazy selection-translator mount
        selectionFeature.unmount?.();
        selectedText = '';
        selectionFeature.mount(runtime);
        selectedText = 'pointer selected';
        target.dispatchEvent(new Event('pointerup'));
        expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(4);

        // selectionClickSelectEnabled eagerly mounts even with empty selection
        selectionFeature.unmount?.();
        selectedText = '';
        config.selectionClickSelectEnabled = true;
        selectionFeature.mount(runtime);
        expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(5);
        config.selectionClickSelectEnabled = false;

        // Active full-page translation triggers progress panel mount and unsubscribes trigger
        progressListener?.({active: true});
        expect(unsubscribeProgress).toHaveBeenCalledOnce();
        expect(mocks.mountTranslationProgressPanel).toHaveBeenCalledWith(ctx);

        // When full-page translation is already active at mount time, mounts immediately
        mocks.isFullPageTranslationActive.mockReturnValue(true);
        progressFeature.mount(runtime);
        expect(mocks.mountTranslationProgressPanel).toHaveBeenCalledTimes(2);

        selectionFeature.unmount?.();
        progressFeature.unmount?.();
        expect(mocks.unmountSelectionTranslator).toHaveBeenCalled();
        expect(mocks.unmountTranslationProgressPanel).toHaveBeenCalled();
    });

    it('wires the smart highlight quick toggle port into mountFloatingBall when informationHighlight is provided', async () => {
        const config = preferences();
        let active = false;
        let phase = 'active';
        let stateListener: ((state: {enabled: boolean; phase: string}) => void) | undefined;
        const unsubscribe = vi.fn();
        const highlightRuntime = {
            isSupported: vi.fn(() => true),
            getState: vi.fn(() => ({enabled: active, phase, sessionId: '1', processedParagraphs: 0, queuedParagraphs: 0, highlightedSpans: 0, mode: 'keywords' as const})),
            setEnabled: vi.fn((next: boolean) => {
                active = phase === 'unsupported' ? false : next;
                const snapshot = highlightRuntime.getState();
                stateListener?.(snapshot);
                return snapshot;
            }),
            subscribe: vi.fn((cb: (state: {enabled: boolean; phase: string}) => void) => {
                stateListener = cb;
                return unsubscribe;
            }),
        };
        const features = createReaderContentFeatures(ctx, config, highlightRuntime as never);
        const floatingBallFeature = features.find(f => f.id === 'floating-ball')!;
        floatingBallFeature.mount({ctx, signal: new AbortController().signal, isCurrent: () => true});

        expect(mocks.mountFloatingBall).toHaveBeenCalledOnce();
        const port = mocks.mountFloatingBall.mock.calls[0][1];
        expect(port.isSupported()).toBe(true);
        expect(port.isActive()).toBe(false);
        const seen: boolean[] = [];
        const stop = port.subscribe((value: boolean) => seen.push(value));
        port.toggle({isTrusted: true} as MouseEvent);
        expect(seen).toEqual([true]);
        expect(port.isActive()).toBe(true);
        expect(mocks.showPageNotice).toHaveBeenLastCalledWith(expect.any(String), 'success', {key: 'information-highlight'});
        port.toggle({isTrusted: true} as MouseEvent);
        expect(seen).toEqual([true, false]);

        phase = 'unsupported';
        port.toggle({isTrusted: true} as MouseEvent);
        expect(highlightRuntime.setEnabled).toHaveBeenCalledTimes(3);
        expect(mocks.showPageNotice).toHaveBeenLastCalledWith(expect.any(String), 'error', {key: 'information-highlight'});
        stop();
        expect(unsubscribe).toHaveBeenCalledOnce();
    });
});
