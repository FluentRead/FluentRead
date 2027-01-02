import {afterEach, describe, expect, it, vi} from 'vitest';
import type {ContentScriptContext} from 'wxt/utils/content-script-context';
import {Config} from '@/src/core/config/model';
import {createReaderContentFeatures} from '@/src/app/content/readerFeatures';

import {createMouseSelectionGestureTracker, createPendingModifierShortcutTracker, isKeyboardSelectionKeydown, isPureModifierSelectionShortcut} from '@/src/features/selection-translation/core';

const mocks = vi.hoisted(() => ({
    createMouseSelectionGestureTracker: vi.fn(),
    createPendingModifierShortcutTracker: vi.fn(),
    isAreaTranslatorMounted: vi.fn(),
    isFloatingBallAllowedOnPage: vi.fn(),
    isFullPageTranslationActive: vi.fn(),
    isImageTranslatorMounted: vi.fn(),
    isImageTranslatorNeeded: vi.fn(),
    isKeyboardSelectionKeydown: vi.fn(),
    isMangaReaderPage: vi.fn(),
    isPureModifierSelectionShortcut: vi.fn(),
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
    syncMountedSelection: vi.fn(),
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
        mocks.createMouseSelectionGestureTracker.mockImplementation(() => createMouseSelectionGestureTracker());
        mocks.createPendingModifierShortcutTracker.mockImplementation(() => createPendingModifierShortcutTracker());
        mocks.isKeyboardSelectionKeydown.mockImplementation((event: Pick<KeyboardEvent, 'key' | 'shiftKey'>) => isKeyboardSelectionKeydown(event));
        mocks.isPureModifierSelectionShortcut.mockImplementation((shortcut: string) => isPureModifierSelectionShortcut(shortcut));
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
        expect(enabled()).toEqual([false, false, false, false, false, true, false]);
        Object.assign(config, {
            disableFloatingBall: false, disableSelectionTranslator: false,
            selectionTranslatorMode: 'disabled', imageTranslationMangaEnabled: true,
        });
        mocks.isFloatingBallAllowedOnPage.mockReturnValue(false);
        mocks.isMangaReaderPage.mockReturnValue(false);
        expect(enabled()).toEqual([false, false, false, false, false, true, false]);
    });

    it('lazy-mounts selection-translator and translation-progress-panel until first valid mode-respecting demand', async () => {
        vi.stubEnv('BROWSER', 'userscript');
        mocks.createMouseSelectionGestureTracker.mockImplementation(() => createMouseSelectionGestureTracker());
        mocks.createPendingModifierShortcutTracker.mockImplementation(() => createPendingModifierShortcutTracker());
        mocks.isKeyboardSelectionKeydown.mockImplementation((event: Pick<KeyboardEvent, 'key' | 'shiftKey'>) => isKeyboardSelectionKeydown(event));
        mocks.isPureModifierSelectionShortcut.mockImplementation((shortcut: string) => isPureModifierSelectionShortcut(shortcut));
        const listeners = new Map<string, Set<(event: Record<string, unknown>) => void>>();
        const winListeners = new Map<string, Set<(event: Record<string, unknown>) => void>>();
        const addEventListener = (type: string, listener: (event: Record<string, unknown>) => void, options?: {signal?: AbortSignal}) => {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type)!.add(listener);
            options?.signal?.addEventListener('abort', () => listeners.get(type)?.delete(listener), {once: true});
        };
        const addWinListener = (type: string, listener: (event: Record<string, unknown>) => void, options?: {signal?: AbortSignal}) => {
            if (!winListeners.has(type)) winListeners.set(type, new Set());
            winListeners.get(type)!.add(listener);
            options?.signal?.addEventListener('abort', () => winListeners.get(type)?.delete(listener), {once: true});
        };
        const removeWinListener = (type: string, listener: (event: Record<string, unknown>) => void) => {
            winListeners.get(type)?.delete(listener);
        };
        const dispatch = (type: string, event: Record<string, unknown>) => {
            for (const listener of [...(listeners.get(type) ?? [])]) listener(event);
        };
        const dispatchWin = (type: string, event: Record<string, unknown> = {}) => {
            for (const listener of [...(winListeners.get(type) ?? [])]) listener(event);
        };
        let selectedText = '';
        let rangeCount = 1;
        let activeElement: Record<string, unknown> | null = null;
        let hostElement: Record<string, unknown> | null = null;
        const getElementById = vi.fn(() => hostElement);
        vi.stubGlobal('window', {
            addEventListener: addWinListener,
            removeEventListener: removeWinListener,
            getSelection: () => ({
                toString: () => selectedText,
                rangeCount,
                getRangeAt: () => ({cloneRange: () => ({cloned: true})}),
            }),
        });
        vi.stubGlobal('document', {
            addEventListener,
            getElementById,
            get activeElement() { return activeElement; },
        });
        mocks.isFullPageTranslationActive.mockReturnValue(false);
        const unsubscribeProgress = vi.fn();
        let progressListener: ((progress: {active: boolean}) => void) | undefined;
        mocks.subscribeFullPageTranslationProgress.mockImplementation((listener) => {
            progressListener = listener;
            return unsubscribeProgress;
        });

        const config = preferences();
        config.selectionTranslatorTrigger = 'icon';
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

        // Untrusted events, secondary pointer, double-click, Shift+click, cancelled drag, dragstart, blur, stale unchanged selection, editable Shift+Arrow, empty/zero-range selection do not mount
        selectedText = 'accidental click';
        dispatch('selectionchange', {isTrusted: false});
        dispatch('selectionchange', {isTrusted: true}); // not tracking mouse
        dispatch('keydown', {isTrusted: true, key: 'a', code: 'KeyA'}); // non-shortcut mode keydown
        dispatch('pointerdown', {isTrusted: false, button: 0, pointerType: 'mouse', clientX: 10, clientY: 10});
        dispatch('mousedown', {isTrusted: false, button: 0, detail: 1, clientX: 10, clientY: 10});
        dispatch('pointermove', {isTrusted: false, pointerType: 'mouse', clientX: 100, clientY: 10});
        dispatch('pointerup', {isTrusted: false, button: 0, pointerType: 'mouse', clientX: 100, clientY: 10});
        dispatch('keydown', {isTrusted: false, key: 'Control', ctrlKey: true});
        dispatch('keyup', {isTrusted: false, key: 'ArrowRight', shiftKey: true});
        // Non-primary pointerdown + stray pointerup without tracking
        dispatch('pointerdown', {isTrusted: true, button: 0, pointerType: 'mouse', isPrimary: false, clientX: 10, clientY: 10});
        dispatch('pointerup', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 100, clientY: 10});
        // Double-click
        dispatch('pointerdown', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 20, clientY: 20});
        dispatch('mousedown', {isTrusted: true, button: 0, detail: 2, clientX: 20, clientY: 20});
        dispatch('pointerup', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 20, clientY: 20});
        // Shift+click
        dispatch('pointerdown', {isTrusted: true, button: 0, pointerType: 'mouse', shiftKey: true, clientX: 40, clientY: 20});
        dispatch('mousedown', {isTrusted: true, button: 0, detail: 1, clientX: 40, clientY: 20});
        dispatch('pointerup', {isTrusted: true, button: 0, pointerType: 'mouse', shiftKey: true, clientX: 40, clientY: 20});
        // Unrelated drag over stale selection without selectionchange -> rejected by selection-delta guard
        dispatch('pointerdown', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 10, clientY: 10});
        dispatch('pointermove', {isTrusted: true, pointerType: 'mouse', clientX: 120, clientY: 10});
        dispatch('pointerup', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 120, clientY: 10});
        // pointercancel, dragstart, blur cancel active drag
        dispatch('pointerdown', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 10, clientY: 10});
        dispatch('pointermove', {isTrusted: true, pointerType: 'mouse', clientX: 120, clientY: 10});
        dispatch('pointercancel', {isTrusted: true, pointerType: 'mouse'});
        dispatch('pointerup', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 120, clientY: 10});
        dispatch('pointerdown', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 10, clientY: 10});
        dispatch('dragstart', {isTrusted: true});
        dispatch('pointerup', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 120, clientY: 10});
        dispatch('pointerdown', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 10, clientY: 10});
        dispatchWin('blur');
        dispatch('pointerup', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 120, clientY: 10});
        // Shift+ArrowRight inside editable textarea does not mount
        activeElement = {tagName: 'TEXTAREA', getAttribute: () => null, closest: () => null, selectionStart: 0, selectionEnd: 4, value: 'edit text'};
        dispatch('keyup', {isTrusted: true, key: 'ArrowRight', shiftKey: true, composedPath: () => [activeElement]});
        activeElement = null;
        dispatch('keyup', {isTrusted: true, key: 'Shift', shiftKey: false});
        // Empty selection and zero-range selection do not mount
        selectedText = '';
        dispatch('pointerdown', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 10, clientY: 10});
        dispatch('pointermove', {isTrusted: true, pointerType: 'mouse', clientX: 100, clientY: 10});
        dispatch('pointerup', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 100, clientY: 10});
        selectedText = 'no range';
        rangeCount = 0;
        dispatch('keyup', {isTrusted: true, key: 'ArrowRight', shiftKey: true});
        selectedText = '';
        rangeCount = 1;
        progressListener?.({active: false});
        expect(mocks.mountSelectionTranslator).not.toHaveBeenCalled();
        expect(mocks.mountTranslationProgressPanel).not.toHaveBeenCalled();

        // contextMenu mode NEVER auto-mounts on drag, touch, or Shift+Arrow
        config.selectionTranslatorTrigger = 'contextMenu';
        dispatch('pointerdown', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 10, clientY: 10});
        selectedText = 'context only';
        dispatch('selectionchange', {isTrusted: true});
        dispatch('pointerup', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 110, clientY: 10});
        dispatch('pointerup', {isTrusted: true, button: 0, pointerType: 'touch', clientX: 10, clientY: 10});
        dispatch('keyup', {isTrusted: true, key: 'ArrowRight', shiftKey: true});
        expect(mocks.mountSelectionTranslator).not.toHaveBeenCalled();

        // First genuine mouse drag-select in icon mode mounts selection-translator and syncs WITHOUT forcing tooltip
        config.selectionTranslatorTrigger = 'icon';
        selectedText = '';
        mocks.mountSelectionTranslator.mockResolvedValue(undefined);
        dispatch('pointerdown', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 10, clientY: 10});
        dispatch('mousedown', {isTrusted: true, button: 0, detail: 1, clientX: 10, clientY: 10});
        dispatch('pointermove', {isTrusted: true, pointerType: 'mouse', clientX: 110, clientY: 10});
        selectedText = 'hello world';
        dispatch('selectionchange', {isTrusted: true});
        dispatch('pointerup', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 110, clientY: 10});
        await vi.waitFor(() => expect(mocks.mountSelectionTranslator).toHaveBeenCalledWith(ctx));
        await Promise.resolve();
        expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(1);
        expect(mocks.syncMountedSelection).toHaveBeenCalledOnce();
        expect(mocks.syncMountedSelection).toHaveBeenCalledWith({shortcutTriggered: false, pointerAnchor: {x: 110, y: 10}});

        // Touch selection in auto-trigger mode mounts and syncs respecting trigger mode (shortcutTriggered: false)
        selectionFeature.unmount?.();
        selectedText = '';
        selectionFeature.mount(runtime);
        selectedText = 'touch word';
        dispatch('pointerdown', {isTrusted: true, button: 0, pointerType: 'touch', clientX: 10, clientY: 10});
        dispatch('pointermove', {isTrusted: true, pointerType: 'touch', clientX: 10, clientY: 10});
        dispatch('pointerup', {isTrusted: true, button: 0, pointerType: 'touch', clientX: 10, clientY: 10});
        await vi.waitFor(() => expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(2));
        expect(mocks.syncMountedSelection).toHaveBeenLastCalledWith({shortcutTriggered: false, pointerAnchor: undefined});

        // Shift shortcut mode: Shift+mousedown drag is rejected, raw drag without Shift stays quiet, clean Shift tap & drag-then-Shift mount with shortcutTriggered: true
        selectionFeature.unmount?.();
        selectedText = '';
        config.selectionTranslatorTrigger = 'Shift';
        selectionFeature.mount(runtime);
        dispatch('pointerdown', {isTrusted: true, button: 0, pointerType: 'mouse', shiftKey: true, clientX: 10, clientY: 10});
        selectedText = 'shift mousedown drag';
        dispatch('selectionchange', {isTrusted: true});
        dispatch('pointerup', {isTrusted: true, button: 0, pointerType: 'mouse', shiftKey: true, clientX: 80, clientY: 10});
        expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(2);
        // Raw drag without Shift held stays quiet
        selectedText = '';
        dispatch('pointerdown', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 10, clientY: 10});
        selectedText = 'raw drag';
        dispatch('selectionchange', {isTrusted: true});
        dispatch('pointerup', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 80, clientY: 10});
        expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(2);
        // Shift+Tab cancels pure Shift tap
        dispatch('keydown', {isTrusted: true, key: 'Shift', code: 'ShiftLeft', shiftKey: true});
        dispatch('keydown', {isTrusted: true, key: 'Shift', code: 'ShiftLeft', shiftKey: true}); // idempotent arm while already armed
        dispatch('keydown', {isTrusted: true, key: 'Tab', code: 'Tab', shiftKey: true});
        dispatch('keydown', {isTrusted: true, key: 'a', code: 'KeyA'}); // ignored state after cancel
        dispatch('keyup', {isTrusted: true, key: 'Shift', code: 'ShiftLeft'});
        expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(2);
        // Shift+Wheel (trusted cancels, untrusted ignored) and Shift+contextmenu cancel pure Shift tap without mounting
        dispatch('keydown', {isTrusted: true, key: 'Shift', code: 'ShiftLeft', shiftKey: true});
        expect(winListeners.get('wheel')?.size ?? 0).toBe(1);
        dispatchWin('wheel', {isTrusted: false});
        expect(winListeners.get('wheel')?.size ?? 0).toBe(1);
        dispatchWin('wheel', {isTrusted: true});
        expect(winListeners.get('wheel')?.size ?? 0).toBe(0);
        dispatch('keyup', {isTrusted: true, key: 'Shift', code: 'ShiftLeft'});
        expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(2);
        dispatch('keydown', {isTrusted: true, key: 'Shift', code: 'ShiftLeft', shiftKey: true});
        dispatch('contextmenu', {isTrusted: true});
        expect(winListeners.get('wheel')?.size ?? 0).toBe(0);
        dispatch('keyup', {isTrusted: true, key: 'Shift', code: 'ShiftLeft'});
        expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(2);
        // Clean Shift tap activates with shortcutTriggered: true
        dispatch('keydown', {isTrusted: true, key: 'Shift', code: 'ShiftLeft', shiftKey: true});
        dispatch('keyup', {isTrusted: true, key: 'Shift', code: 'ShiftLeft'});
        expect(winListeners.get('wheel')?.size ?? 0).toBe(0);
        await vi.waitFor(() => expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(3));
        expect(mocks.syncMountedSelection).toHaveBeenLastCalledWith({shortcutTriggered: true, pointerAnchor: undefined});

        // Drag-first then press Shift/Control/Alt before release mounts with shortcutTriggered: true (and handles non-finite coords)
        for (const [trigger, modKey] of [['Shift', 'shiftKey'], ['Control', 'ctrlKey'], ['Alt', 'altKey']] as const) {
            selectionFeature.unmount?.();
            selectedText = '';
            config.selectionTranslatorTrigger = trigger;
            selectionFeature.mount(runtime);
            dispatch('pointerdown', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 10, clientY: 10});
            dispatch('pointermove', {isTrusted: true, pointerType: 'mouse', clientX: 80, clientY: 10});
            selectedText = `${trigger} release drag`;
            dispatch('selectionchange', {isTrusted: true});
            dispatch('pointerup', {isTrusted: true, button: 0, pointerType: 'mouse', [modKey]: true, clientX: trigger === 'Alt' ? Number.NaN : 80, clientY: 10});
            await vi.waitFor(() => expect(mocks.syncMountedSelection).toHaveBeenLastCalledWith({
                shortcutTriggered: true,
                pointerAnchor: trigger === 'Alt' ? null : {x: 80, y: 10},
            }));
        }

        // Custom shortcut F9 mounts with shortcutTriggered: true on keydown (and prevents default); empty custom falls back to auto drag
        selectionFeature.unmount?.();
        selectedText = '';
        config.selectionTranslatorTrigger = 'custom';
        config.customSelectionTranslatorHotkey = 'F9';
        selectionFeature.mount(runtime);
        selectedText = 'custom shortcut text';
        const f9Event = {isTrusted: true, key: 'F9', code: 'F9', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, repeat: false, isComposing: false, preventDefault: vi.fn(), stopPropagation: vi.fn()};
        dispatch('keydown', f9Event);
        expect(f9Event.preventDefault).toHaveBeenCalledOnce();
        expect(f9Event.stopPropagation).toHaveBeenCalledOnce();
        await vi.waitFor(() => expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(7));

        selectionFeature.unmount?.();
        selectedText = '';
        config.selectionTranslatorTrigger = 'custom';
        config.customSelectionTranslatorHotkey = '';
        selectionFeature.mount(runtime);
        dispatch('pointerdown', {isTrusted: true, button: 0, pointerType: 'mouse', ctrlKey: true, clientX: 10, clientY: 10});
        selectedText = 'empty custom';
        dispatch('pointerup', {isTrusted: true, button: 0, pointerType: 'mouse', ctrlKey: true, clientX: 50, clientY: 10});
        expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(7);

        // If container was already mounted externally (e.g. context menu), activate disarms without remounting
        selectionFeature.unmount?.();
        selectedText = '';
        config.selectionTranslatorTrigger = 'icon';
        selectionFeature.mount(runtime);
        hostElement = {id: 'fluent-read-selection-translator-container'};
        selectedText = 'already mounted externally';
        dispatch('keyup', {isTrusted: true, key: 'ArrowRight', shiftKey: true});
        expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(7);
        hostElement = null;

        // When selection clears before mount resolves, keyboard Shift+ArrowRight does not sync stale selection
        selectionFeature.unmount?.();
        selectedText = '';
        config.selectionTranslatorTrigger = 'icon';
        selectionFeature.mount(runtime);
        const syncCountBeforeLate = mocks.syncMountedSelection.mock.calls.length;
        let resolveLateMount!: () => void;
        mocks.mountSelectionTranslator.mockReturnValueOnce(new Promise<void>((r) => {resolveLateMount = r;}));
        selectedText = 'temp';
        dispatch('keyup', {isTrusted: true, key: 'ArrowRight', shiftKey: true});
        expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(8);
        selectedText = '';
        resolveLateMount();
        await Promise.resolve();
        expect(mocks.syncMountedSelection).toHaveBeenCalledTimes(syncCountBeforeLate);

        // Native text-control selection at boot mounts immediately; collapsed or non-input activeElement does not
        selectionFeature.unmount?.();
        selectedText = '';
        activeElement = {tagName: 'DIV'};
        selectionFeature.mount(runtime);
        expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(8);
        selectionFeature.unmount?.();
        activeElement = {tagName: 'TEXTAREA', selectionStart: 2, selectionEnd: 2, value: 'hello world'};
        selectionFeature.mount(runtime);
        expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(8);
        selectionFeature.unmount?.();
        activeElement = {tagName: 'TEXTAREA', selectionStart: 0, selectionEnd: 5, value: 'hello world'};
        selectionFeature.mount(runtime);
        expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(9);
        selectionFeature.unmount?.();
        activeElement = {tagName: 'INPUT', selectionStart: 0, selectionEnd: 5, value: 'hello world'};
        selectionFeature.mount(runtime);
        expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(10);
        activeElement = null;

        // If DOM text is already selected at mount time, mounts immediately
        selectionFeature.unmount?.();
        selectedText = 'already selected';
        selectionFeature.mount(runtime);
        expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(11);

        // selectionClickSelectEnabled eagerly mounts even with empty selection
        selectionFeature.unmount?.();
        selectedText = '';
        config.selectionClickSelectEnabled = true;
        selectionFeature.mount(runtime);
        expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(12);
        config.selectionClickSelectEnabled = false;

        // Multi-click defaults to enabled: editable double-click stays blocked, empty selection stays quiet, opt-out false blocks double-click, while default/enabled non-editable double-click (including custom host & stale focused input) mounts & syncs
        selectionFeature.unmount?.();
        selectedText = '';
        config.selectionTranslatorTrigger = 'icon';
        config.selectionTranslatorMultiClick = false;
        selectionFeature.mount(runtime);
        dispatch('pointerdown', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 22, clientY: 22});
        dispatch('mousedown', {isTrusted: true, button: 0, detail: 2, clientX: 22, clientY: 22});
        selectedText = 'opted out word';
        dispatch('selectionchange', {isTrusted: true});
        dispatch('pointerup', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 22, clientY: 22});
        expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(12);

        // Default / true: editable double-click stays blocked, empty selection stays quiet
        selectedText = '';
        config.selectionTranslatorMultiClick = true;
        activeElement = {tagName: 'TEXTAREA', getAttribute: () => null, closest: () => null, selectionStart: 0, selectionEnd: 9, value: 'edit word'};
        dispatch('pointerdown', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 25, clientY: 25, composedPath: () => [activeElement]});
        dispatch('mousedown', {isTrusted: true, button: 0, detail: 2, clientX: 25, clientY: 25});
        dispatch('selectionchange', {isTrusted: true});
        dispatch('pointerup', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 25, clientY: 25, composedPath: () => [activeElement]});
        expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(12);

        // Stale focused <input> does NOT block double-clicking unrelated prose <p>
        activeElement = {tagName: 'INPUT', getAttribute: () => 'text', closest: () => null, selectionStart: 0, selectionEnd: 0, value: 'query'};
        const proseNode = {tagName: 'P', getAttribute: () => null, closest: () => null};
        selectedText = '';
        dispatch('pointerdown', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 30, clientY: 30, composedPath: () => [proseNode]});
        dispatch('mousedown', {isTrusted: true, button: 0, detail: 2, clientX: 30, clientY: 30});
        dispatch('pointerup', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 30, clientY: 30, composedPath: () => [proseNode]});
        expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(12);

        // Realistic Click 1 -> Click 2 on prose while stale <input> holds activeElement mounts & syncs
        dispatch('pointerdown', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 40, clientY: 40, composedPath: () => [proseNode]});
        dispatch('mousedown', {isTrusted: true, button: 0, detail: 1, clientX: 40, clientY: 40});
        dispatch('pointerup', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 40, clientY: 40, composedPath: () => [proseNode]});
        dispatch('pointerdown', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 40, clientY: 40, composedPath: () => [proseNode]});
        dispatch('mousedown', {isTrusted: true, button: 0, detail: 2, clientX: 40, clientY: 40});
        selectedText = 'double clicked';
        dispatch('selectionchange', {isTrusted: true});
        dispatch('pointerup', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 40, clientY: 40, composedPath: () => [proseNode]});
        await vi.waitFor(() => expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(13));
        expect(mocks.syncMountedSelection).toHaveBeenLastCalledWith({shortcutTriggered: false, pointerAnchor: {x: 40, y: 40}});

        // Custom Web Component host (opaque custom element) double-click mounts & syncs
        selectionFeature.unmount?.();
        selectedText = '';
        const customCard = {tagName: 'CUSTOM-ARTICLE-CARD', getAttribute: () => null, hasAttribute: () => true, closest: () => null};
        activeElement = customCard;
        selectionFeature.mount(runtime);
        dispatch('pointerdown', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 55, clientY: 55, composedPath: () => [customCard]});
        dispatch('mousedown', {isTrusted: true, button: 0, detail: 2, clientX: 55, clientY: 55});
        selectedText = 'custom host word';
        dispatch('selectionchange', {isTrusted: true});
        dispatch('pointerup', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 55, clientY: 55, composedPath: () => [customCard]});
        await vi.waitFor(() => expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(14));
        expect(mocks.syncMountedSelection).toHaveBeenLastCalledWith({shortcutTriggered: false, pointerAnchor: {x: 55, y: 55}});
        activeElement = null;
        config.selectionTranslatorMultiClick = false;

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

    it('swallows rejected lazy mountSelectionTranslator without unhandled rejection', async () => {
        const listeners = new Map<string, Set<(event: Record<string, unknown>) => void>>();
        let selectedText = '';
        vi.stubGlobal('window', {
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            getSelection: () => ({toString: () => selectedText, rangeCount: selectedText ? 1 : 0, getRangeAt: () => ({cloneRange: () => ({})})}),
        });
        vi.stubGlobal('document', {
            addEventListener: (type: string, cb: (event: Record<string, unknown>) => void) => {
                if (!listeners.has(type)) listeners.set(type, new Set());
                listeners.get(type)!.add(cb);
            },
            getElementById: () => null,
            activeElement: null,
        });
        mocks.createMouseSelectionGestureTracker.mockImplementation(() => createMouseSelectionGestureTracker());
        mocks.createPendingModifierShortcutTracker.mockImplementation(() => createPendingModifierShortcutTracker());
        mocks.mountSelectionTranslator.mockClear();
        mocks.mountSelectionTranslator.mockRejectedValueOnce(new Error('context invalidated'));
        const features = createReaderContentFeatures(ctx, Object.assign(preferences(), {selectionTranslatorMode: 'direct', selectionTranslatorTrigger: 'icon'}));
        const selection = features.find(f => f.id === 'selection-translator')!;
        selection.mount({ctx, signal: new AbortController().signal, isCurrent: () => true});
        for (const cb of [...(listeners.get('pointerdown') ?? [])]) cb({isTrusted: true, button: 0, pointerType: 'mouse', clientX: 10, clientY: 10});
        for (const cb of [...(listeners.get('mousedown') ?? [])]) cb({isTrusted: true, button: 0, detail: 1, clientX: 10, clientY: 10});
        for (const cb of [...(listeners.get('pointermove') ?? [])]) cb({isTrusted: true, pointerType: 'mouse', clientX: 110, clientY: 10});
        selectedText = 'hello';
        for (const cb of [...(listeners.get('selectionchange') ?? [])]) cb({isTrusted: true});
        for (const cb of [...(listeners.get('pointerup') ?? [])]) cb({isTrusted: true, button: 0, pointerType: 'mouse', clientX: 110, clientY: 10});
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(mocks.mountSelectionTranslator).toHaveBeenCalledOnce();
    });

    it('detects open Shadow DOM selections (shadowRoot.getSelection and getComposedRanges) during cold-start lazy mount while ignoring FluentRead own shadow hosts', async () => {
        const listeners = new Map<string, Set<(event: Record<string, unknown>) => void>>();
        let shadowSelectedText = '';
        let composedRanges: Array<Record<string, unknown>> = [];
        let hasCreateRange = true;
        const ownHost = {nodeType: 1, isConnected: true, id: 'fluent-read-floating-ball-container', hasAttribute: () => false};
        const ownShadow = {nodeType: 11, host: ownHost, getSelection: () => ({rangeCount: 1, toString: () => 'own ui', getRangeAt: () => ({})})};
        const ownAliasHost = {nodeType: 1, isConnected: true, id: 'fluentread-toast-host', hasAttribute: () => false};
        const ownAliasShadow = {nodeType: 11, host: ownAliasHost, getSelection: () => ({rangeCount: 1, toString: () => 'own alias ui', getRangeAt: () => ({})})};
        const ownAttrHost = {nodeType: 1, isConnected: true, id: 'custom-host', hasAttribute: (name: string) => name === 'data-fr-ui'};
        const ownAttrShadow = {nodeType: 11, host: ownAttrHost, getSelection: () => ({rangeCount: 1, toString: () => 'own attr ui', getRangeAt: () => ({})})};
        const ownAltAttrHost = {nodeType: 1, isConnected: true, id: 'custom-host-2', hasAttribute: (name: string) => name === 'data-fluentread-ui'};
        const ownAltAttrShadow = {nodeType: 11, host: ownAltAttrHost, getSelection: () => ({rangeCount: 1, toString: () => 'own alt attr ui', getRangeAt: () => ({})})};
        const disconnectedShadow = {nodeType: 11, host: {nodeType: 1, isConnected: false, id: '', hasAttribute: () => false}};
        const pageHost = {nodeType: 1, isConnected: true, id: 'article-shadow-host', hasAttribute: () => false};
        const pageParagraph = {tagName: 'P', getAttribute: () => null, closest: () => null};
        const shadowRange = {commonAncestorContainer: pageParagraph, startContainer: pageParagraph, endContainer: pageParagraph};
        const pageShadow: Record<string, unknown> = {
            nodeType: 11,
            host: pageHost,
            getSelection: () => shadowSelectedText
                ? {rangeCount: 1, toString: () => shadowSelectedText, getRangeAt: () => shadowRange}
                : {rangeCount: 0, toString: () => '', getRangeAt: () => shadowRange},
        };
        const nestedHost = {nodeType: 1, isConnected: true, id: 'nested-shadow-host', hasAttribute: () => false, shadowRoot: pageShadow};
        const outerShadow = {nodeType: 11, host: nestedHost, activeElement: nestedHost};
        let activeElement: Record<string, unknown> | null = nestedHost;
        vi.stubGlobal('window', {
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            getSelection: () => ({
                toString: () => '',
                rangeCount: 0,
                getRangeAt: () => shadowRange,
                getComposedRanges: () => composedRanges,
            }),
        });
        vi.stubGlobal('document', {
            addEventListener: (type: string, cb: (event: Record<string, unknown>) => void) => {
                if (!listeners.has(type)) listeners.set(type, new Set());
                listeners.get(type)!.add(cb);
            },
            getElementById: () => null,
            get activeElement() { return activeElement; },
            get createRange() {
                return hasCreateRange
                    ? () => {
                        let current = '';
                        return {
                            setStart: (node: {text?: string; throws?: boolean}) => {
                                if (node.throws) throw new Error('IndexSizeError');
                                current = node.text ?? '';
                            },
                            setEnd: () => {},
                            toString: () => current,
                        };
                    }
                    : undefined;
            },
        });
        mocks.createMouseSelectionGestureTracker.mockImplementation(() => createMouseSelectionGestureTracker());
        mocks.createPendingModifierShortcutTracker.mockImplementation(() => createPendingModifierShortcutTracker());
        mocks.isKeyboardSelectionKeydown.mockImplementation((event: Pick<KeyboardEvent, 'key' | 'shiftKey'>) => isKeyboardSelectionKeydown(event));
        mocks.isPureModifierSelectionShortcut.mockImplementation((shortcut: string) => isPureModifierSelectionShortcut(shortcut));
        mocks.mountSelectionTranslator.mockResolvedValue(undefined);

        const config = Object.assign(preferences(), {selectionTranslatorTrigger: 'icon', selectionTranslatorMultiClick: true});
        const features = createReaderContentFeatures(ctx, config);
        const selection = features.find(f => f.id === 'selection-translator')!;
        const runtime = {ctx, signal: new AbortController().signal, isCurrent: () => true};
        const fire = (type: string, event: Record<string, unknown>) => {
            for (const cb of [...(listeners.get(type) ?? [])]) cb(event);
        };

        // 1. Chromium path: whitespace-only shadow selection stays quiet, non-empty shadowRoot.getSelection() triggers lazy mount on double-click
        selection.mount(runtime);
        shadowSelectedText = '   ';
        fire('pointerdown', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 60, clientY: 60, composedPath: () => [pageParagraph, pageShadow, ownShadow, ownAliasShadow, ownAttrShadow, ownAltAttrShadow, disconnectedShadow, outerShadow]});
        fire('mousedown', {isTrusted: true, button: 0, detail: 2, clientX: 60, clientY: 60});
        fire('pointerup', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 60, clientY: 60, composedPath: () => [pageParagraph, pageShadow, ownShadow]});
        expect(mocks.mountSelectionTranslator).not.toHaveBeenCalled();

        shadowSelectedText = '';
        fire('pointerdown', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 60, clientY: 60, composedPath: () => [pageParagraph, pageShadow, ownShadow, ownAliasShadow, ownAttrShadow, ownAltAttrShadow, disconnectedShadow, outerShadow]});
        fire('mousedown', {isTrusted: true, button: 0, detail: 2, clientX: 60, clientY: 60});
        shadowSelectedText = 'shadow word';
        fire('selectionchange', {isTrusted: true});
        fire('pointerup', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 60, clientY: 60, composedPath: () => [pageParagraph, pageShadow, ownShadow]});
        await vi.waitFor(() => expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(1));
        expect(mocks.syncMountedSelection).toHaveBeenLastCalledWith({shortcutTriggered: false, pointerAnchor: {x: 60, y: 60}});

        // 2. W3C getComposedRanges path (without shadowRoot.getSelection): skips collapsed/cross-root/empty ranges, mounts on valid range
        selection.unmount?.();
        shadowSelectedText = '';
        delete pageShadow.getSelection;
        activeElement = null;
        selection.mount(runtime);
        const rootA = {};
        const rootB = {};
        hasCreateRange = false;
        composedRanges = [{collapsed: false, startContainer: {text: 'no createRange', getRootNode: () => rootA}, startOffset: 0, endContainer: {getRootNode: () => rootA}, endOffset: 5}];
        fire('pointerdown', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 70, clientY: 70, composedPath: () => [pageParagraph, pageShadow]});
        fire('mousedown', {isTrusted: true, button: 0, detail: 2, clientX: 70, clientY: 70});
        fire('pointerup', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 70, clientY: 70, composedPath: () => [pageParagraph, pageShadow]});
        expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(1);

        hasCreateRange = true;
        composedRanges = [
            {collapsed: true, startContainer: {text: 'collapsed', getRootNode: () => rootA}, startOffset: 0, endContainer: {getRootNode: () => rootA}, endOffset: 0},
            {collapsed: false, startContainer: {text: 'cross', getRootNode: () => rootA}, startOffset: 0, endContainer: {getRootNode: () => rootB}, endOffset: 5},
            {collapsed: false, startContainer: {throws: true, getRootNode: () => rootA}, startOffset: 99, endContainer: {getRootNode: () => rootA}, endOffset: 100},
            {collapsed: false, startContainer: {text: '   ', getRootNode: () => rootA}, startOffset: 0, endContainer: {getRootNode: () => rootA}, endOffset: 3},
            {collapsed: false, startContainer: {text: 'composed shadow word', getRootNode: () => rootA}, startOffset: 0, endContainer: {getRootNode: () => rootA}, endOffset: 20},
        ];
        fire('pointerdown', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 80, clientY: 80, composedPath: () => [pageParagraph, pageShadow]});
        fire('mousedown', {isTrusted: true, button: 0, detail: 2, clientX: 80, clientY: 80});
        fire('selectionchange', {isTrusted: true});
        fire('pointerup', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 80, clientY: 80, composedPath: () => [pageParagraph, pageShadow]});
        await vi.waitFor(() => expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(2));
        expect(mocks.syncMountedSelection).toHaveBeenLastCalledWith({shortcutTriggered: false, pointerAnchor: {x: 80, y: 80}});
        selection.unmount?.();
    });

    it('guards lazy getComposedRanges errors (with Safari varargs fallback) and non-array returns during cold-start selection detection', async () => {
        const listeners = new Map<string, Set<(event: Record<string, unknown>) => void>>();
        const pageHost = {nodeType: 1, isConnected: true, id: 'shadow-host', hasAttribute: () => false};
        const pageParagraph = {tagName: 'P', getAttribute: () => null, closest: () => null};
        const pageShadow: Record<string, unknown> = {nodeType: 11, host: pageHost};
        const rootA = {};
        const validRange = {collapsed: false, startContainer: {text: 'safari varargs word', getRootNode: () => rootA}, startOffset: 0, endContainer: {getRootNode: () => rootA}, endOffset: 19};
        let getComposedRangesImpl: (...args: unknown[]) => unknown = () => { throw new Error('detached shadow root'); };
        vi.stubGlobal('window', {
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            getSelection: () => ({
                toString: () => '',
                rangeCount: 0,
                getRangeAt: () => ({}),
                getComposedRanges: (...args: unknown[]) => getComposedRangesImpl(...args),
            }),
        });
        vi.stubGlobal('document', {
            addEventListener: (type: string, cb: (event: Record<string, unknown>) => void) => {
                if (!listeners.has(type)) listeners.set(type, new Set());
                listeners.get(type)!.add(cb);
            },
            getElementById: () => null,
            activeElement: null,
            createRange: () => {
                let current = '';
                return {
                    setStart: (node: {text?: string}) => { current = node.text ?? ''; },
                    setEnd: () => {},
                    toString: () => current,
                };
            },
        });
        mocks.createMouseSelectionGestureTracker.mockImplementation(() => createMouseSelectionGestureTracker());
        mocks.createPendingModifierShortcutTracker.mockImplementation(() => createPendingModifierShortcutTracker());
        mocks.isKeyboardSelectionKeydown.mockImplementation((event: Pick<KeyboardEvent, 'key' | 'shiftKey'>) => isKeyboardSelectionKeydown(event));
        mocks.isPureModifierSelectionShortcut.mockImplementation((shortcut: string) => isPureModifierSelectionShortcut(shortcut));
        mocks.mountSelectionTranslator.mockResolvedValue(undefined);

        const config = Object.assign(preferences(), {selectionTranslatorTrigger: 'icon', selectionTranslatorMultiClick: true});
        const features = createReaderContentFeatures(ctx, config);
        const selection = features.find(f => f.id === 'selection-translator')!;
        const runtime = {ctx, signal: new AbortController().signal, isCurrent: () => true};
        const fire = (type: string, event: Record<string, unknown>) => {
            for (const cb of [...(listeners.get(type) ?? [])]) cb(event);
        };
        const triggerDoubleClick = (x: number, y: number) => {
            fire('pointerdown', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: x, clientY: y, composedPath: () => [pageParagraph, pageShadow]});
            fire('mousedown', {isTrusted: true, button: 0, detail: 2, clientX: x, clientY: y});
            fire('selectionchange', {isTrusted: true});
            fire('pointerup', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: x, clientY: y, composedPath: () => [pageParagraph, pageShadow]});
        };

        selection.mount(runtime);
        // 1. Both object and varargs forms throw -> safely ignored without throwing
        expect(() => triggerDoubleClick(20, 20)).not.toThrow();
        expect(mocks.mountSelectionTranslator).not.toHaveBeenCalled();

        // 2. Non-array return value -> safely ignored
        getComposedRangesImpl = () => ({invalid: true});
        expect(() => triggerDoubleClick(30, 30)).not.toThrow();
        expect(mocks.mountSelectionTranslator).not.toHaveBeenCalled();

        // 3. Object form throws, Safari varargs fallback succeeds -> mounts selection translator
        getComposedRangesImpl = (first: unknown) => {
            if (first && typeof first === 'object' && 'shadowRoots' in first) throw new TypeError('legacy varargs');
            return [validRange];
        };
        triggerDoubleClick(40, 40);
        await vi.waitFor(() => expect(mocks.mountSelectionTranslator).toHaveBeenCalledTimes(1));
        expect(mocks.syncMountedSelection).toHaveBeenLastCalledWith({shortcutTriggered: false, pointerAnchor: {x: 40, y: 40}});
        selection.unmount?.();
    });

    it('keeps progress panel silent on idle and healthy translations when translationProgressPanelEnabled is false, auto-mounts on failure, and handles live toggle', () => {
        const runtime = {ctx, signal: new AbortController().signal, isCurrent: () => true};
        const unsubscribe = vi.fn();
        let progressListener: ((progress: {active: boolean; failed?: number}) => void) | undefined;
        mocks.isFullPageTranslationActive.mockReturnValue(false);
        mocks.isTranslationProgressPanelMounted.mockReturnValue(false);
        mocks.subscribeFullPageTranslationProgress.mockImplementation((listener) => {
            progressListener = listener;
            return unsubscribe;
        });

        const config = Object.assign(preferences(), {translationProgressPanelEnabled: false});
        const features = createReaderContentFeatures(ctx, config);
        const progressFeature = features.find((f) => f.id === 'translation-progress-panel')!;

        // 1. Idle page & healthy full-page translation remain completely silent (zero mountTranslationProgressPanel call)
        expect(progressFeature.isEnabled()).toBe(true);
        progressFeature.mount(runtime);
        expect(mocks.mountTranslationProgressPanel).not.toHaveBeenCalled();
        expect(progressFeature.isMounted?.()).toBe(true);

        progressListener?.({active: false});
        progressListener?.({active: true});
        progressListener?.({active: true, failed: 0});
        expect(mocks.mountTranslationProgressPanel).not.toHaveBeenCalled();
        expect(progressFeature.isMounted?.()).toBe(true);

        // 2. Live toggle translationProgressPanelEnabled false -> true mid-translation marks isMounted false so registry mounts immediately
        config.translationProgressPanelEnabled = true;
        expect(progressFeature.isMounted?.()).toBe(false);
        progressFeature.mount(runtime);
        expect(unsubscribe).toHaveBeenCalledOnce();
        expect(mocks.mountTranslationProgressPanel).toHaveBeenCalledWith(ctx);

        // 3. Reset & verify failure auto-realization when translationProgressPanelEnabled === false
        progressFeature.unmount?.();
        expect(mocks.unmountTranslationProgressPanel).toHaveBeenCalledOnce();
        mocks.mountTranslationProgressPanel.mockClear();
        unsubscribe.mockClear();
        config.translationProgressPanelEnabled = false;
        progressFeature.mount(runtime);
        expect(mocks.mountTranslationProgressPanel).not.toHaveBeenCalled();
        progressListener?.({active: true, failed: 2});
        expect(unsubscribe).toHaveBeenCalledOnce();
        expect(mocks.mountTranslationProgressPanel).toHaveBeenCalledWith(ctx);

        // 4. Synchronous initial delivery with active failure unsubscribes immediately without leaking
        progressFeature.unmount?.();
        mocks.mountTranslationProgressPanel.mockClear();
        const syncUnsubscribe = vi.fn();
        mocks.subscribeFullPageTranslationProgress.mockImplementationOnce((listener) => {
            listener({active: true, failed: 1});
            return syncUnsubscribe;
        });
        progressFeature.mount(runtime);
        expect(syncUnsubscribe).toHaveBeenCalledOnce();
        expect(mocks.mountTranslationProgressPanel).toHaveBeenCalledWith(ctx);
        expect(progressFeature.isMounted?.()).toBe(false);
    });
});
