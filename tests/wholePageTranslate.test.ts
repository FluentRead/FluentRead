import {parseHTML} from 'linkedom';
import * as Vue from 'vue';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {ContentScriptContext} from 'wxt/utils/content-script-context';
import {Config, normalizeConfig} from '@/src/core/config/model';
import {
    DEFAULT_WHOLE_PAGE_TRANSLATE_BAR_VISIBILITY,
    DEFAULT_WHOLE_PAGE_TRANSLATE_ENABLED,
    DEFAULT_WHOLE_PAGE_TRANSLATE_HOTKEY,
    WHOLE_PAGE_TRANSLATE_HOTKEY_OPTIONS,
    WHOLE_PAGE_TRANSLATE_PROFILE_ID,
    matchesWholePageTranslateHotkey,
    normalizeCustomWholePageTranslateHotkey,
    normalizeWholePageTranslateBarVisibility,
    normalizeWholePageTranslateEnabled,
    normalizeWholePageTranslateHotkey,
    resolveWholePageTranslateHotkey,
    shouldShowWholePageTranslateBar,
    wholePageTranslateHotkeyDisplayName,
} from '@/src/core/config/wholePageTranslate';
import {collectReservedHotkeyOwners, findHotkeyConflict} from '@/src/core/config/hotkeyConflicts';
import {findClickSelectionHotkeyConflict} from '@/src/core/config/clickSelection';
import {buildConfigDiff} from '@/src/core/config/diff';
import {
    changeWholePageBarTargetLanguage,
    dismissWholePageBar,
    getWholePageTranslateBarState,
    resetWholePageBarState,
    setWholePageBarViewMode,
    subscribeWholePageTranslateBarState,
    syncWholePageBarState,
    toggleWholePageReplaceTranslation,
    type WholePageTranslateActionPorts,
} from '@/src/features/full-page-translation/content/wholePageTranslateState';
import {buildDefaultCommandCatalog} from '@/src/features/command-palette/core';

const shadowUiMock = vi.hoisted(() => ({
    createVueShadowUi: vi.fn(),
}));
const runtimeMocks = vi.hoisted(() => ({
    autoTranslateEnglishPage: vi.fn(),
    cancelPendingHoverTranslation: vi.fn(),
    getFullPageTranslationFrameState: vi.fn(),
    getFullPageTranslationSessionId: vi.fn(),
    isFullPageTranslationActive: vi.fn(),
    restoreOriginalContent: vi.fn(),
    switchActiveFullPageDisplayMode: vi.fn(),
}));
const progressMocks = vi.hoisted(() => {
    let snapshot = {
        sessionId: 0,
        active: false,
        modalPhase: 'none' as const,
        deferred: 0,
        running: 0,
        remaining: 0,
        queued: 0,
        offscreen: 0,
        completed: 0,
        failed: 0,
        retryable: 0,
    };
    const listeners = new Set<(next: typeof snapshot) => void>();
    return {
        getFullPageTranslationProgress: vi.fn(() => ({...snapshot})),
        subscribeFullPageTranslationProgress: vi.fn((listener: (next: typeof snapshot) => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        }),
        runFullPageFailureAction: vi.fn(() => 1),
        emit(next: Partial<typeof snapshot>) {
            snapshot = {...snapshot, ...next};
            for (const listener of [...listeners]) listener({...snapshot});
        },
        reset() {
            snapshot = {
                sessionId: 0,
                active: false,
                modalPhase: 'none',
                deferred: 0,
                running: 0,
                remaining: 0,
                queued: 0,
                offscreen: 0,
                completed: 0,
                failed: 0,
                retryable: 0,
            };
            listeners.clear();
        },
    };
});
const configStoreMocks = vi.hoisted(() => {
    const storeConfig: Record<string, unknown> = {
        on: true,
        to: 'zh-Hans',
        uiLanguage: 'zh-CN',
        theme: 'auto',
        animations: true,
        alwaysTranslateDomains: [] as string[],
        wholePageTranslateEnabled: true,
        wholePageTranslateHotkey: 'Alt+Shift+T',
        customWholePageTranslateHotkey: '',
        wholePageTranslateBarVisibility: 'mode-only',
    };
    const listeners = new Set<(next: Record<string, unknown>) => void>();
    return {
        config: storeConfig,
        subscribeConfig: vi.fn((listener: (next: Record<string, unknown>) => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        }),
        requestConfigPatch: vi.fn(async (_patch: unknown, sender?: (msg: Record<string, unknown>) => Promise<unknown>) => {
            if (sender) await sender({type: 'persistConfig'});
            return {success: true};
        }),
        emit(patch: Record<string, unknown>) {
            Object.assign(storeConfig, patch);
            for (const listener of [...listeners]) listener(storeConfig);
        },
        reset(defaults: Record<string, unknown>) {
            for (const key of Object.keys(storeConfig)) delete storeConfig[key];
            Object.assign(storeConfig, defaults);
            listeners.clear();
        },
    };
});
const pointerMock = vi.hoisted(() => ({
    cancelPointerSelectionSession: vi.fn(),
}));
const elMessageMock = vi.hoisted(() => ({
    warning: vi.fn(),
}));
const browserSendMessageMock = vi.hoisted(() => vi.fn(async () => ({success: true})));
const customHotkeyDialogProps = vi.hoisted(() => ({
    latest: null as null | {
        modelValue: boolean;
        currentValue: string;
        validate?: (hotkey: string) => string;
        onUpdateModelValue?: (val: boolean) => void;
        onConfirm?: (hotkey: string) => void;
        onCancel?: () => void;
    },
}));

vi.mock('@/src/platform/shadow-ui', () => shadowUiMock);
vi.mock('@/src/features/full-page-translation/content/runtime', () => runtimeMocks);
vi.mock('@/src/features/full-page-translation/progress', () => ({
    getFullPageTranslationProgress: progressMocks.getFullPageTranslationProgress,
    subscribeFullPageTranslationProgress: progressMocks.subscribeFullPageTranslationProgress,
    runFullPageFailureAction: progressMocks.runFullPageFailureAction,
}));
vi.mock('@/src/services/config/store', () => ({
    config: configStoreMocks.config,
    configReady: Promise.resolve(),
    subscribeConfig: configStoreMocks.subscribeConfig,
    requestConfigPatch: configStoreMocks.requestConfigPatch,
}));
vi.mock('@/src/shared/dom/pointerSelectionSession', () => pointerMock);
vi.mock('webextension-polyfill', () => ({
    default: {
        runtime: {
            sendMessage: browserSendMessageMock,
        },
    },
}));
vi.mock('element-plus', () => ({
    ElMessage: elMessageMock,
    ElTooltip: {render: () => null},
}));
vi.mock('@/src/ui/components/CustomHotkeyInput.vue', () => ({
    __esModule: true,
    default: Vue.defineComponent({
        name: 'CustomHotkeyInput',
        props: ['modelValue', 'currentValue', 'validate'],
        emits: ['update:modelValue', 'confirm', 'cancel'],
        setup(props, {emit}) {
            Vue.watchEffect(() => {
                customHotkeyDialogProps.latest = {
                    modelValue: Boolean(props.modelValue),
                    currentValue: String(props.currentValue ?? ''),
                    validate: props.validate as ((hotkey: string) => string) | undefined,
                    onUpdateModelValue: (val: boolean) => emit('update:modelValue', val),
                    onConfirm: (hotkey: string) => emit('confirm', hotkey),
                    onCancel: () => emit('cancel'),
                };
            });
            return () => Vue.h('div', {'data-testid': 'custom-hotkey-stub'});
        },
    }),
}));

import {
    WHOLE_PAGE_BAR_HOST_ID,
    installWholePageTranslateHotkey,
    isWholePageTranslateBarMounted,
    mountWholePageTranslateBar,
    triggerWholePageReplaceTranslation,
    unmountWholePageTranslateBar,
} from '@/src/features/full-page-translation/content/wholePageTranslateBar';

async function settle(): Promise<void> {
    await Vue.nextTick();
    await Promise.resolve();
    await Promise.resolve();
}

function createLinkedomEnv(url = 'https://docs.example.com/guide') {
    const dom = parseHTML('<!doctype html><html><body><div id="mount"></div></body></html>');
    const win = dom.window as unknown as Window & typeof globalThis;
    Object.defineProperty(win, 'location', {
        value: new URL(url),
        configurable: true,
    });
    (win as unknown as {getComputedStyle: unknown}).getComputedStyle = () => ({
        transitionDelay: '0s',
        transitionDuration: '0s',
        animationDelay: '0s',
        animationDuration: '0s',
    });
    vi.stubGlobal('window', win);
    vi.stubGlobal('getComputedStyle', (win as unknown as {getComputedStyle: unknown}).getComputedStyle);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
        cb(0);
        return 0;
    });
    vi.stubGlobal('document', dom.document);
    vi.stubGlobal('HTMLElement', win.HTMLElement);
    vi.stubGlobal('Element', win.Element);
    vi.stubGlobal('Node', win.Node);
    vi.stubGlobal('Event', win.Event);
    return {dom, win};
}

function createMountedTestApp(
    component: Vue.Component,
    props: Record<string, unknown> = {},
    globalComponents: Record<string, Vue.Component> = {},
) {
    const events = new WeakMap<object, Record<string, (...args: unknown[]) => unknown>>();
    const renderer = Vue.createRenderer({
        patchProp(el: any, key: string, _prev: any, next: any) {
            if (/^on[A-Z]/u.test(key)) {
                const handlers = events.get(el) || {};
                handlers[key] = next;
                events.set(el, handlers);
                return;
            }
            if (key === 'class') { el.className = next ?? ''; return; }
            if (key === 'value') { el.setAttribute('value', String(next ?? '')); return; }
            if (next === undefined || next === null || (next === false && !/^(?:aria-|data-)/u.test(key))) {
                el.removeAttribute(key);
            } else {
                el.setAttribute(key, String(next));
            }
        },
        insert: (child: any, parent: any, anchor: any = null) => parent.insertBefore(child, anchor),
        remove: (child: any) => child.parentNode?.removeChild(child),
        createElement: (tag: string) => Vue.markRaw(document.createElement(tag)) as any,
        createText: (val: string) => document.createTextNode(val),
        createComment: (val: string) => document.createComment(val),
        setText: (node: any, val: string) => { node.nodeValue = val; },
        setElementText: (el: any, val: string) => { el.textContent = val; },
        parentNode: (node: any) => node?.parentNode ?? null,
        nextSibling: (node: any) => node?.nextSibling ?? null,
        querySelector: (sel: string) => document.querySelector(sel),
        setScopeId: () => {},
        cloneNode: (node: any) => node.cloneNode(true),
        insertStaticContent: (html: string, parent: any, anchor: any) => {
            const tpl = document.createElement('template');
            tpl.innerHTML = html;
            const first = tpl.content.firstChild!;
            const last = tpl.content.lastChild!;
            parent.insertBefore(tpl.content, anchor);
            return [first, last];
        },
    });
    const host = document.getElementById('mount')!;
    const reactiveProps = Vue.reactive(props);
    const app = renderer.createApp(Vue.defineComponent({
        setup: () => () => Vue.h(component as any, reactiveProps),
    }));
    for (const [name, comp] of Object.entries(globalComponents)) {
        app.component(name, comp);
    }
    app.mount(host as any);
    return {
        host,
        reactiveProps,
        click: (selector: string) => {
            const el = host.querySelector(selector);
            if (!el) throw new Error(`Element not found: ${selector}`);
            return events.get(el)?.onClick?.({target: el});
        },
        change: (selector: string, value: string) => {
            const el = host.querySelector(selector) as HTMLSelectElement | null;
            if (!el) throw new Error(`Element not found: ${selector}`);
            el.setAttribute('value', value);
            return events.get(el)?.onChange?.({target: {value}});
        },
        triggerEvent: (selector: string, handlerName: string, ...args: unknown[]) => {
            const el = host.querySelector(selector);
            if (!el) throw new Error(`Element not found: ${selector}`);
            return events.get(el)?.[handlerName]?.(...args);
        },
        unmount: () => app.unmount(),
    };
}

function createKeyEvent(init: {
    key: string;
    code: string;
    altKey?: boolean;
    ctrlKey?: boolean;
    shiftKey?: boolean;
    metaKey?: boolean;
    repeat?: boolean;
    isTrusted?: boolean;
}): KeyboardEvent {
    const event = new Event('keydown', {bubbles: true, cancelable: true}) as unknown as KeyboardEvent;
    Object.defineProperties(event, {
        key: {value: init.key},
        code: {value: init.code},
        altKey: {value: init.altKey ?? false},
        ctrlKey: {value: init.ctrlKey ?? false},
        shiftKey: {value: init.shiftKey ?? false},
        metaKey: {value: init.metaKey ?? false},
        repeat: {value: init.repeat ?? false},
        isTrusted: {value: init.isTrusted ?? true},
    });
    return event;
}

describe('whole-page translate core config and conflict rules', () => {
    it('normalizes enabled, hotkey presets, custom hotkeys, and bar visibility safely', () => {
        expect(DEFAULT_WHOLE_PAGE_TRANSLATE_ENABLED).toBe(true);
        expect(DEFAULT_WHOLE_PAGE_TRANSLATE_HOTKEY).toBe('Alt+Shift+T');
        expect(DEFAULT_WHOLE_PAGE_TRANSLATE_BAR_VISIBILITY).toBe('mode-only');
        expect(WHOLE_PAGE_TRANSLATE_HOTKEY_OPTIONS.length).toBeGreaterThanOrEqual(4);

        expect(normalizeWholePageTranslateEnabled(false)).toBe(false);
        expect(normalizeWholePageTranslateEnabled('invalid')).toBe(true);

        expect(normalizeWholePageTranslateHotkey('custom')).toBe('custom');
        expect(normalizeWholePageTranslateHotkey('alt+g')).toBe('Alt+G');
        expect(normalizeWholePageTranslateHotkey('invalid-key')).toBe(DEFAULT_WHOLE_PAGE_TRANSLATE_HOTKEY);
        expect(normalizeWholePageTranslateHotkey(123)).toBe(DEFAULT_WHOLE_PAGE_TRANSLATE_HOTKEY);

        expect(normalizeCustomWholePageTranslateHotkey('ctrl+shift+l')).toBe('Ctrl+Shift+L');
        expect(normalizeCustomWholePageTranslateHotkey(null)).toBe('');

        expect(resolveWholePageTranslateHotkey('Alt+G', '')).toBe('Alt+G');
        expect(resolveWholePageTranslateHotkey('custom', 'Ctrl+Shift+L')).toBe('Ctrl+Shift+L');
        expect(resolveWholePageTranslateHotkey('custom', '')).toBe(DEFAULT_WHOLE_PAGE_TRANSLATE_HOTKEY);
        expect(wholePageTranslateHotkeyDisplayName('Alt+Shift+T', '')).toMatch(/T/u);

        const matchEvent = {key: 'T', code: 'KeyT', altKey: true, shiftKey: true, ctrlKey: false, metaKey: false} as KeyboardEvent;
        const missEvent = {key: 'T', code: 'KeyT', altKey: true, shiftKey: false, ctrlKey: false, metaKey: false} as KeyboardEvent;
        expect(matchesWholePageTranslateHotkey(matchEvent, 'Alt+Shift+T', '')).toBe(true);
        expect(matchesWholePageTranslateHotkey(missEvent, 'Alt+Shift+T', '')).toBe(false);

        expect(normalizeWholePageTranslateBarVisibility('mode-only')).toBe('mode-only');
        expect(normalizeWholePageTranslateBarVisibility('always')).toBe('always');
        expect(normalizeWholePageTranslateBarVisibility('off')).toBe('off');
        expect(normalizeWholePageTranslateBarVisibility('unknown')).toBe('mode-only');

        expect(shouldShowWholePageTranslateBar('off', true, true)).toBe(false);
        expect(shouldShowWholePageTranslateBar('mode-only', true, false)).toBe(true);
        expect(shouldShowWholePageTranslateBar('mode-only', false, true)).toBe(false);
        expect(shouldShowWholePageTranslateBar('always', false, true)).toBe(true);
        expect(shouldShowWholePageTranslateBar('always', true, false)).toBe(true);
        expect(shouldShowWholePageTranslateBar('always', false, false)).toBe(false);
    });

    it('integrates with normalizeConfig, conflict registries, config diff, and command palette catalog', () => {
        const normalized = normalizeConfig({
            wholePageTranslateEnabled: true,
            wholePageTranslateHotkey: 'custom',
            customWholePageTranslateHotkey: '',
            wholePageTranslateBarVisibility: 'always',
        });
        expect(normalized.wholePageTranslateHotkey).toBe(DEFAULT_WHOLE_PAGE_TRANSLATE_HOTKEY);
        expect(normalized.wholePageTranslateBarVisibility).toBe('always');

        const owners = collectReservedHotkeyOwners(normalized);
        expect(owners.some((owner) => owner.featureId === 'wholePageTranslate' && owner.hotkey === 'Alt+Shift+T')).toBe(true);
        expect(findHotkeyConflict(normalized, 'Alt+Shift+T', 'commandPalette')?.featureId).toBe('wholePageTranslate');
        expect(findHotkeyConflict(normalized, 'Alt+Shift+T', 'wholePageTranslate')).toBeNull();
        expect(findClickSelectionHotkeyConflict(normalized, 'Alt+Shift+T')).toBe('极简整页翻译');

        const base = new Config();
        const changed = new Config();
        changed.wholePageTranslateEnabled = false;
        changed.wholePageTranslateHotkey = 'custom';
        changed.customWholePageTranslateHotkey = 'Ctrl+Shift+Y';
        changed.wholePageTranslateBarVisibility = 'off';
        const diffChanges = buildConfigDiff(base, changed).groups.flatMap((group) => group.changes);
        expect(diffChanges.map((item) => item.key)).toEqual(expect.arrayContaining([
            'wholePageTranslateEnabled',
            'wholePageTranslateHotkey',
            'customWholePageTranslateHotkey',
            'wholePageTranslateBarVisibility',
        ]));

        const alwaysCfg = new Config();
        alwaysCfg.wholePageTranslateBarVisibility = 'always';
        const alwaysChanges = buildConfigDiff(base, alwaysCfg).groups.flatMap((group) => group.changes);
        expect(alwaysChanges.some((item) => item.key === 'wholePageTranslateBarVisibility' && item.after === '所有全文翻译都显示')).toBe(true);

        const commands = buildDefaultCommandCatalog({
            translate: (key) => key,
            fullPageActive: false,
            wholePageReplaceActive: true,
            canWholePageReplace: true,
            displayMode: 1,
            floatingBallEnabled: false,
            smartHighlightEnabled: false,
            writingAssistantEnabled: false,
            canAreaTranslate: false,
            canOpenSidepanel: false,
            canOpenDocument: false,
            canSmartHighlight: false,
            shortcuts: {wholePageReplace: 'Alt+Shift+T'},
        });
        const wholePageCmd = commands.find((item) => item.id === 'toggle-whole-page-replace');
        expect(wholePageCmd?.title).toBe('wholePageTranslate.command.restoreTitle');
        expect(wholePageCmd?.shortcut).toBe('Alt+Shift+T');
    });
});

describe('whole-page translate state machine', () => {
    beforeEach(() => {
        resetWholePageBarState('zh-Hans');
    });

    function createPorts(overrides: Partial<WholePageTranslateActionPorts> = {}) {
        let active = false;
        let sessionId = 0;
        let configState = {
            on: true,
            to: 'zh-Hans',
            wholePageTranslateBarVisibility: 'mode-only' as 'mode-only' | 'always' | 'off',
        };
        const ports: WholePageTranslateActionPorts = {
            isFullPageActive: vi.fn(() => active),
            getSessionId: vi.fn(() => (active ? sessionId : undefined)),
            startFullPage: vi.fn(() => {
                active = true;
                sessionId += 1;
                return sessionId;
            }),
            restoreOriginal: vi.fn(() => {
                active = false;
            }),
            switchDisplayMode: vi.fn(() => active),
            cancelPendingHover: vi.fn(),
            getConfig: () => configState,
            ...overrides,
        };
        return {
            ports,
            setActive: (next: boolean, id?: number) => {
                active = next;
                if (id !== undefined) sessionId = id;
            },
            setConfig: (patch: Partial<typeof configState>) => {
                configState = {...configState, ...patch};
            },
        };
    }

    it('toggles whole-page replacement, switches views in-place, changes target language, and dismisses cleanly', () => {
        const harness = createPorts();
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const snapshots: ReturnType<typeof getWholePageTranslateBarState>[] = [];
        const unsubscribe = subscribeWholePageTranslateBarState((next) => snapshots.push(next));
        const badUnsub = subscribeWholePageTranslateBarState(() => {
            throw new Error('listener boom');
        });

        expect(toggleWholePageReplaceTranslation(harness.ports)).toBe(true);
        expect(errorSpy).toHaveBeenCalled();
        badUnsub();
        errorSpy.mockRestore();

        expect(harness.ports.startFullPage).toHaveBeenCalledWith({
            displayMode: 'single',
            scope: 'all',
            fullPageMode: 'viewport',
            targetLanguage: 'zh-Hans',
            profileId: WHOLE_PAGE_TRANSLATE_PROFILE_ID,
        });
        expect(getWholePageTranslateBarState()).toMatchObject({
            visible: true,
            modeActive: true,
            viewMode: 'single',
            targetLanguage: 'zh-Hans',
            fullPageActive: true,
            activeSessionId: 1,
        });

        expect(setWholePageBarViewMode('bilingual', harness.ports)).toBe(true);
        expect(harness.ports.switchDisplayMode).toHaveBeenCalledWith('bilingual');
        expect(getWholePageTranslateBarState().viewMode).toBe('bilingual');

        expect(setWholePageBarViewMode('original', harness.ports)).toBe(true);
        expect(harness.ports.restoreOriginal).toHaveBeenCalledTimes(1);
        expect(getWholePageTranslateBarState()).toMatchObject({
            visible: true,
            modeActive: true,
            viewMode: 'original',
            fullPageActive: false,
        });
        syncWholePageBarState(
            {active: false, sessionId: 0},
            {sessionId: null},
            {on: true, to: 'zh-Hans', wholePageTranslateBarVisibility: 'mode-only'},
        );
        expect(getWholePageTranslateBarState().visible).toBe(true);

        expect(changeWholePageBarTargetLanguage('ja', harness.ports)).toBe(true);
        expect(getWholePageTranslateBarState().targetLanguage).toBe('ja');
        expect(changeWholePageBarTargetLanguage('ja', harness.ports)).toBe(false);
        expect(changeWholePageBarTargetLanguage('   ', harness.ports)).toBe(false);

        expect(setWholePageBarViewMode('single', harness.ports)).toBe(true);
        expect(harness.ports.startFullPage).toHaveBeenLastCalledWith({
            displayMode: 'single',
            scope: 'all',
            fullPageMode: 'viewport',
            targetLanguage: 'ja',
            profileId: WHOLE_PAGE_TRANSLATE_PROFILE_ID,
        });

        expect(setWholePageBarViewMode('bilingual', harness.ports)).toBe(true);
        expect(changeWholePageBarTargetLanguage('fr', harness.ports)).toBe(true);
        expect(harness.ports.startFullPage).toHaveBeenLastCalledWith({
            displayMode: 'bilingual',
            scope: 'all',
            fullPageMode: 'viewport',
            targetLanguage: 'fr',
            profileId: WHOLE_PAGE_TRANSLATE_PROFILE_ID,
        });

        dismissWholePageBar();
        expect(getWholePageTranslateBarState().visible).toBe(false);
        expect(getWholePageTranslateBarState().fullPageActive).toBe(true);

        expect(toggleWholePageReplaceTranslation(harness.ports)).toBe(false);
        expect(getWholePageTranslateBarState().modeActive).toBe(false);
        expect(snapshots.length).toBeGreaterThan(3);
        unsubscribe();
    });

    it('handles disabled config, failed start/switch, external sessions, and original-state dismiss', () => {
        const harness = createPorts();
        harness.setConfig({on: false});
        expect(toggleWholePageReplaceTranslation(harness.ports)).toBe(false);
        expect(setWholePageBarViewMode('original', harness.ports)).toBe(false);
        expect(changeWholePageBarTargetLanguage('en', harness.ports)).toBe(false);

        harness.setConfig({on: true});
        harness.setActive(true, 9);
        expect(toggleWholePageReplaceTranslation(harness.ports)).toBe(true);
        expect(harness.ports.restoreOriginal).toHaveBeenCalledTimes(1);

        const failSwitchPorts = createPorts({switchDisplayMode: vi.fn(() => false)});
        failSwitchPorts.setActive(true, 2);
        expect(setWholePageBarViewMode('bilingual', failSwitchPorts.ports)).toBe(false);

        const failStartPorts = createPorts({startFullPage: vi.fn(() => undefined)});
        expect(toggleWholePageReplaceTranslation(failStartPorts.ports)).toBe(false);
        expect(setWholePageBarViewMode('single', failStartPorts.ports)).toBe(false);
        failStartPorts.setActive(true, 3);
        expect(changeWholePageBarTargetLanguage('de', failStartPorts.ports)).toBe(false);

        syncWholePageBarState(
            {active: true, sessionId: 20},
            {sessionId: 20, translationConfig: {profileId: WHOLE_PAGE_TRANSLATE_PROFILE_ID, displayMode: 'single', targetLanguage: 'en'} as never},
            {on: true, to: 'zh-Hans', wholePageTranslateBarVisibility: 'mode-only'},
        );
        expect(getWholePageTranslateBarState()).toMatchObject({visible: true, modeActive: true, viewMode: 'single', targetLanguage: 'en'});

        // 已收起同会话再次同步保持隐藏
        dismissWholePageBar();
        syncWholePageBarState(
            {active: true, sessionId: 20},
            {sessionId: 20, translationConfig: {profileId: WHOLE_PAGE_TRANSLATE_PROFILE_ID, displayMode: 'single', targetLanguage: 'en'} as never},
            {on: true, to: 'zh-Hans', wholePageTranslateBarVisibility: 'mode-only'},
        );
        expect(getWholePageTranslateBarState().visible).toBe(false);

        // 外部启动新的非极简会话
        syncWholePageBarState(
            {active: true, sessionId: 21},
            {sessionId: 21, translationConfig: {displayMode: 'bilingual', targetLanguage: ''} as never},
            {on: true, to: 'zh-Hans', wholePageTranslateBarVisibility: 'always'},
        );
        expect(getWholePageTranslateBarState()).toMatchObject({visible: true, modeActive: false, viewMode: 'bilingual', targetLanguage: 'zh-Hans'});

        // 同会话状态无变化时不重复通知
        syncWholePageBarState(
            {active: true, sessionId: 21},
            {sessionId: 21, translationConfig: {displayMode: 'bilingual', targetLanguage: 'zh-Hans'} as never},
            {on: true, to: 'zh-Hans', wholePageTranslateBarVisibility: 'always'},
        );

        // targetLanguage 为空时回退 config.to
        resetWholePageBarState('');
        syncWholePageBarState(
            {active: false, sessionId: 0},
            {sessionId: null},
            {on: true, to: 'zh-Hans', wholePageTranslateBarVisibility: 'mode-only'},
        );
        expect(getWholePageTranslateBarState().targetLanguage).toBe('zh-Hans');

        // 已是原文态再点原文不额外调用 restoreOriginal；且空 targetLanguage 回退 config.to
        resetWholePageBarState('');
        const origHarness = createPorts();
        expect(setWholePageBarViewMode('original', origHarness.ports)).toBe(true);
        expect(origHarness.ports.restoreOriginal).not.toHaveBeenCalled();
        resetWholePageBarState('');
        expect(setWholePageBarViewMode('single', origHarness.ports)).toBe(true);
        // 活跃态但 getSessionId 返回 undefined 时沿用 state.activeSessionId
        const noIdPorts = createPorts({getSessionId: vi.fn(() => undefined)});
        noIdPorts.setActive(true, 0);
        expect(setWholePageBarViewMode('single', noIdPorts.ports)).toBe(true);

        syncWholePageBarState(
            {active: true, sessionId: 21},
            {sessionId: 21, translationConfig: {displayMode: 'bilingual', targetLanguage: 'zh-Hans'} as never},
            {on: false, to: 'zh-Hans', wholePageTranslateBarVisibility: 'always'},
        );
        expect(getWholePageTranslateBarState().visible).toBe(false);

        syncWholePageBarState(
            {active: false, sessionId: 0},
            {sessionId: null},
            {on: true, to: 'zh-Hans', wholePageTranslateBarVisibility: 'mode-only'},
        );
        expect(getWholePageTranslateBarState().visible).toBe(false);

        expect(setWholePageBarViewMode('original', harness.ports)).toBe(true);
        dismissWholePageBar();
        expect(getWholePageTranslateBarState()).toMatchObject({visible: false, modeActive: false});
    });
});

describe('whole-page translate bar lifecycle, hotkey, and Vue components', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        progressMocks.reset();
        configStoreMocks.reset({...new Config()});
        resetWholePageBarState('zh-Hans');
        unmountWholePageTranslateBar();
        createLinkedomEnv();
        runtimeMocks.isFullPageTranslationActive.mockReturnValue(false);
        runtimeMocks.getFullPageTranslationSessionId.mockReturnValue(undefined);
        runtimeMocks.getFullPageTranslationFrameState.mockReturnValue({revision: 1, sessionId: null});
        runtimeMocks.autoTranslateEnglishPage.mockReturnValue(1);
        runtimeMocks.switchActiveFullPageDisplayMode.mockReturnValue(true);
    });

    afterEach(() => {
        unmountWholePageTranslateBar();
        vi.unstubAllGlobals();
    });

    it('mounts Shadow UI lazily only when visible and handles detach, stale mount, errors, and hotkey', async () => {
        const remove = vi.fn();
        const shadowHost = document.createElement('div');
        document.body.appendChild(shadowHost);
        shadowUiMock.createVueShadowUi.mockResolvedValue({
            shadowHost,
            mounted: {instance: {ok: true}},
            remove,
        });
        const ctx = {isInvalid: false} as ContentScriptContext;

        // 未挂载控制器时触发翻译不会创建 Shadow UI
        expect(triggerWholePageReplaceTranslation()).toBe(true);
        expect(shadowUiMock.createVueShadowUi).not.toHaveBeenCalled();
        resetWholePageBarState('zh-Hans');

        mountWholePageTranslateBar(ctx);
        expect(isWholePageTranslateBarMounted()).toBe(true);
        expect(shadowUiMock.createVueShadowUi).not.toHaveBeenCalled();

        mountWholePageTranslateBar(ctx);
        expect(shadowUiMock.createVueShadowUi).not.toHaveBeenCalled();

        expect(triggerWholePageReplaceTranslation()).toBe(true);
        expect(pointerMock.cancelPointerSelectionSession).toHaveBeenCalled();
        await settle();
        expect(shadowUiMock.createVueShadowUi).toHaveBeenCalledTimes(1);
        expect(shadowUiMock.createVueShadowUi).toHaveBeenCalledWith(ctx, expect.objectContaining({
            hostId: WHOLE_PAGE_BAR_HOST_ID,
        }));

        // barUi 已连接时复用现有实例，不重新创建
        runtimeMocks.getFullPageTranslationFrameState.mockReturnValue({
            revision: 2,
            sessionId: 1,
            translationConfig: {
                profileId: WHOLE_PAGE_TRANSLATE_PROFILE_ID,
                displayMode: 'single',
                targetLanguage: 'zh-Hans',
            },
        });
        progressMocks.emit({active: true, sessionId: 1, running: 1});
        mountWholePageTranslateBar();
        await settle();
        expect(shadowUiMock.createVueShadowUi).toHaveBeenCalledTimes(1);

        shadowHost.remove();
        configStoreMocks.emit({theme: 'dark'});
        await settle();
        expect(remove).toHaveBeenCalledTimes(1);
        expect(shadowUiMock.createVueShadowUi).toHaveBeenCalledTimes(2);

        // 关闭顶条可见性后再触发不会调用 ensureBarUiMounted
        configStoreMocks.config.wholePageTranslateBarVisibility = 'off';
        expect(triggerWholePageReplaceTranslation()).toBe(true);
        configStoreMocks.config.wholePageTranslateBarVisibility = 'mode-only';

        progressMocks.emit({active: true, sessionId: 2, running: 1});
        await settle();

        unmountWholePageTranslateBar();
        let resolveLate!: (value: unknown) => void;
        const lateRemove = vi.fn();
        shadowUiMock.createVueShadowUi.mockImplementationOnce(() => new Promise((resolve) => {
            resolveLate = resolve;
        }));
        mountWholePageTranslateBar(ctx);
        triggerWholePageReplaceTranslation();
        configStoreMocks.emit({theme: 'light'});
        unmountWholePageTranslateBar();
        resolveLate({shadowHost: document.createElement('div'), mounted: {instance: {}}, remove: lateRemove});
        await settle();
        expect(lateRemove).toHaveBeenCalledOnce();

        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        shadowUiMock.createVueShadowUi.mockImplementationOnce(() => {
            throw new Error('sync boom');
        });
        mountWholePageTranslateBar(ctx);
        triggerWholePageReplaceTranslation();
        expect(errorSpy).toHaveBeenCalled();

        unmountWholePageTranslateBar();
        shadowUiMock.createVueShadowUi.mockRejectedValueOnce(new Error('async boom'));
        mountWholePageTranslateBar(ctx);
        triggerWholePageReplaceTranslation();
        await settle();
        expect(errorSpy).toHaveBeenCalledTimes(2);
        errorSpy.mockRestore();

        const controller = new AbortController();
        const onTriggered = vi.fn();
        const shouldReserveSelectionShortcut = vi.fn(() => false);
        installWholePageTranslateHotkey(controller.signal, {
            isSiteDisabled: () => false,
            shouldReserveSelectionShortcut,
            onTriggered,
        });

        document.dispatchEvent(createKeyEvent({key: 'T', code: 'KeyT', altKey: true, shiftKey: true, isTrusted: false}));
        document.dispatchEvent(createKeyEvent({key: 'T', code: 'KeyT', altKey: true, shiftKey: true, repeat: true}));
        document.dispatchEvent(createKeyEvent({key: 'X', code: 'KeyX', altKey: true}));
        expect(onTriggered).not.toHaveBeenCalled();

        document.dispatchEvent(createKeyEvent({key: 'T', code: 'KeyT', altKey: true, shiftKey: true}));
        expect(onTriggered).toHaveBeenCalledTimes(1);

        shouldReserveSelectionShortcut.mockReturnValueOnce(true);
        document.dispatchEvent(createKeyEvent({key: 'T', code: 'KeyT', altKey: true, shiftKey: true}));
        expect(onTriggered).toHaveBeenCalledTimes(1);

        configStoreMocks.config.wholePageTranslateEnabled = false;
        document.dispatchEvent(createKeyEvent({key: 'T', code: 'KeyT', altKey: true, shiftKey: true}));
        expect(onTriggered).toHaveBeenCalledTimes(1);
        controller.abort();
    });

    it('renders WholePageTranslateBar states and delegates view mode, language, retry, site rule, and dismiss', async () => {
        const mediaListeners: Array<(event: MediaQueryListEvent) => void> = [];
        (window as unknown as {matchMedia: unknown}).matchMedia = vi.fn(() => ({
            matches: false,
            addEventListener: (_: string, handler: (event: MediaQueryListEvent) => void) => {
                mediaListeners.push(handler);
            },
            removeEventListener: vi.fn(),
        }));

        runtimeMocks.isFullPageTranslationActive.mockReturnValue(true);
        runtimeMocks.getFullPageTranslationSessionId.mockReturnValue(5);
        progressMocks.emit({active: true, sessionId: 5, running: 2, queued: 1, failed: 0, retryable: 0});
        syncWholePageBarState(
            {active: true, sessionId: 5},
            {sessionId: 5, translationConfig: {profileId: WHOLE_PAGE_TRANSLATE_PROFILE_ID, displayMode: 'single', targetLanguage: 'zh-Hans'} as never},
            {on: true, to: 'zh-Hans', wholePageTranslateBarVisibility: 'mode-only'},
        );

        const WholePageTranslateBar = (await import('@/src/features/full-page-translation/ui/WholePageTranslateBar.vue')).default;
        const app = createMountedTestApp(WholePageTranslateBar);
        await settle();

        expect(app.host.querySelector('[data-testid="whole-page-translate-bar"]')).not.toBeNull();
        expect(app.host.textContent).toContain('正在翻译网页');

        // 排队态（running=0, queued=1）与深色主题显式配置
        progressMocks.emit({active: true, sessionId: 5, running: 0, queued: 1, failed: undefined as unknown as number, retryable: undefined as unknown as number});
        configStoreMocks.emit({theme: 'dark'});
        await settle();
        expect(app.host.textContent).toContain('正在翻译网页');
        expect(app.host.querySelector('[data-testid="whole-page-translate-bar"]')!.className).toContain('fr-dark');

        progressMocks.emit({active: true, sessionId: 5, running: 0, queued: 0, completed: 10, failed: 0, retryable: 0});
        configStoreMocks.emit({theme: 'auto', animations: false});
        mediaListeners.forEach((listener) => listener({matches: true} as MediaQueryListEvent));
        await settle();
        expect(app.host.textContent).toContain('已翻译网页');
        const barEl = app.host.querySelector('[data-testid="whole-page-translate-bar"]')!;
        expect(barEl.className).toContain('fr-dark');
        expect(barEl.className).toContain('fr-static');

        // 失败态 + 不可重试（retryable 为 undefined 与 0）与可重试分支
        progressMocks.emit({active: true, sessionId: 5, running: 0, queued: 0, failed: 2, retryable: undefined as unknown as number});
        await settle();
        expect(app.host.querySelector('[data-testid="whole-page-bar-retry"]')).toBeNull();
        progressMocks.emit({active: true, sessionId: 5, running: 0, queued: 0, failed: 2, retryable: 0});
        await settle();
        expect(app.host.querySelector('[data-testid="whole-page-bar-retry"]')).toBeNull();
        progressMocks.emit({active: true, sessionId: 5, running: 0, queued: 0, failed: 2, retryable: 2});
        await settle();
        expect(app.host.textContent).toContain('2 处翻译失败');
        app.click('[data-testid="whole-page-bar-retry"]');
        expect(progressMocks.runFullPageFailureAction).toHaveBeenCalledWith(5, 'retry');

        // 活跃态关闭后 failedCount 为 0
        progressMocks.emit({active: false, sessionId: 0, running: 0, queued: 0, failed: 0, retryable: 0});
        await settle();
        progressMocks.emit({active: true, sessionId: 5, running: 0, queued: 0, failed: 0, retryable: 0});
        await settle();

        app.click('[data-testid="whole-page-bar-mode-bilingual"]');
        expect(runtimeMocks.switchActiveFullPageDisplayMode).toHaveBeenCalledWith('bilingual');
        app.click('[data-testid="whole-page-bar-mode-single"]');
        expect(runtimeMocks.switchActiveFullPageDisplayMode).toHaveBeenCalledWith('single');
        app.click('[data-testid="whole-page-bar-mode-original"]');
        await settle();
        expect(runtimeMocks.restoreOriginalContent).toHaveBeenCalled();
        expect(app.host.textContent).toContain('已显示原文');

        app.change('[data-testid="whole-page-bar-language"]', 'ja');
        await settle();
        expect(getWholePageTranslateBarState().targetLanguage).toBe('ja');

        app.click('[data-testid="whole-page-bar-always-site"]');
        await settle();
        expect(browserSendMessageMock).toHaveBeenCalled();
        expect(configStoreMocks.requestConfigPatch).toHaveBeenCalledWith(
            {alwaysTranslateDomains: ['example.com']},
            expect.any(Function),
        );
        // 再次点击移除域名（成功路径）
        configStoreMocks.config.alwaysTranslateDomains = ['example.com'];
        await app.click('[data-testid="whole-page-bar-always-site"]');
        await settle();
        expect(configStoreMocks.requestConfigPatch).toHaveBeenLastCalledWith(
            {alwaysTranslateDomains: []},
            expect.any(Function),
        );
        // 失败时回滚
        configStoreMocks.config.alwaysTranslateDomains = ['example.com'];
        configStoreMocks.requestConfigPatch.mockRejectedValueOnce(new Error('save failed'));
        await app.click('[data-testid="whole-page-bar-always-site"]');
        await settle();
        expect(app.host.querySelector('[data-testid="whole-page-bar-always-site"]')?.getAttribute('aria-pressed')).toBe('true');

        app.click('[data-testid="whole-page-bar-close"]');
        await settle();
        expect(app.host.querySelector('[data-testid="whole-page-translate-bar"]')).toBeNull();
        app.unmount();
    });

    it('manages WholePageTranslateSettings enable toggle, presets, custom hotkey conflicts, and visibility', async () => {
        const cfg = Vue.reactive(new Config());
        cfg.floatingBallHotkey = 'Alt+T';
        cfg.commandPaletteEnabled = true;
        cfg.commandPaletteHotkey = 'Alt+K';

        const switchStub = Vue.defineComponent({
            props: ['modelValue'],
            emits: ['change', 'update:modelValue'],
            setup: (props, {emit, attrs}) => () => Vue.h('button', {
                ...attrs,
                'data-value': String(props.modelValue),
                onClick: () => emit('change', !props.modelValue),
            }),
        });
        const selectStub = Vue.defineComponent({
            props: ['modelValue', 'disabled'],
            emits: ['change'],
            setup: (props, {emit, slots, attrs}) => () => Vue.h('select', {
                ...attrs,
                value: props.modelValue,
                disabled: props.disabled,
                onChange: (event: Event) => emit('change', (event.target as HTMLSelectElement).value),
            }, slots.default?.()),
        });
        const optionStub = Vue.defineComponent({
            props: ['value', 'label'],
            setup: (props) => () => Vue.h('option', {value: props.value}, props.label),
        });
        const buttonStub = Vue.defineComponent({
            props: ['disabled'],
            emits: ['click'],
            setup: (props, {emit, slots, attrs}) => () => Vue.h('button', {
                ...attrs,
                disabled: props.disabled,
                onClick: () => emit('click'),
            }, slots.default?.()),
        });
        const iconStub = Vue.defineComponent({
            setup: (_props, {slots}) => () => Vue.h('span', slots.default?.()),
        });

        const WholePageTranslateSettings = (await import('@/src/features/settings/ui/WholePageTranslateSettings.vue')).default;
        const app = createMountedTestApp(WholePageTranslateSettings, {config: cfg, active: true}, {
            ElSwitch: switchStub,
            ElSelect: selectStub,
            ElOption: optionStub,
            ElButton: buttonStub,
            ElIcon: iconStub,
        });
        await settle();

        app.click('[data-testid="whole-page-translate-enabled"]');
        await settle();
        expect(cfg.wholePageTranslateEnabled).toBe(false);
        app.click('[data-testid="whole-page-translate-enabled"]');
        await settle();
        expect(cfg.wholePageTranslateEnabled).toBe(true);

        cfg.wholePageTranslateEnabled = false;
        cfg.wholePageTranslateHotkey = 'custom';
        cfg.customWholePageTranslateHotkey = 'Alt+T';
        await settle();
        app.click('[data-testid="whole-page-translate-enabled"]');
        await settle();
        expect(cfg.wholePageTranslateEnabled).toBe(false);
        expect(elMessageMock.warning).toHaveBeenCalled();

        cfg.wholePageTranslateHotkey = 'Alt+Shift+T';
        cfg.customWholePageTranslateHotkey = '';
        cfg.wholePageTranslateEnabled = true;
        await settle();
        app.change('[data-testid="whole-page-translate-hotkey"]', 'Alt+G');
        await settle();
        expect(cfg.wholePageTranslateHotkey).toBe('Alt+G');

        cfg.quickTranslationProfiles = [{
            id: 'p1',
            enabled: true,
            action: 'full-page',
            hotkey: 'Shift+T',
            service: '',
            model: '',
            targetLanguage: '',
            displayMode: 'inherit',
            fullPageMode: 'inherit',
        }];
        app.change('[data-testid="whole-page-translate-hotkey"]', 'Shift+T');
        await settle();
        expect(cfg.wholePageTranslateHotkey).toBe('Alt+G');

        app.change('[data-testid="whole-page-translate-hotkey"]', 'custom');
        await vi.waitFor(() => expect(customHotkeyDialogProps.latest).toBeTruthy());
        await settle();
        expect(customHotkeyDialogProps.latest?.validate?.('')).toBe('');
        expect(customHotkeyDialogProps.latest?.validate?.('Alt+K')).toContain('冲突');
        expect(customHotkeyDialogProps.latest?.validate?.('Ctrl+Shift+U')).toBe('');
        // 渲染 custom 但 customWholePageTranslateHotkey 为空的占位分支
        cfg.wholePageTranslateHotkey = 'custom';
        cfg.customWholePageTranslateHotkey = '';
        await settle();
        expect(app.host.textContent).toContain('点击录制自定义快捷键');
        cfg.wholePageTranslateHotkey = 'Alt+G';
        await settle();
        app.change('[data-testid="whole-page-translate-hotkey"]', 'custom');
        await settle();
        customHotkeyDialogProps.latest?.onConfirm?.('Alt+K');
        await settle();
        expect(cfg.wholePageTranslateHotkey).toBe('Alt+G');
        customHotkeyDialogProps.latest?.onConfirm?.('Ctrl+Shift+U');
        await settle();
        expect(cfg.wholePageTranslateHotkey).toBe('custom');
        expect(cfg.customWholePageTranslateHotkey).toBe('Ctrl+Shift+U');

        cfg.wholePageTranslateHotkey = 'Alt+G';
        await settle();
        app.change('[data-testid="whole-page-translate-hotkey"]', 'custom');
        await settle();
        expect(cfg.wholePageTranslateHotkey).toBe('custom');
        // 点击编辑自定义快捷键按钮、取消回调与 v-model 更新
        app.click('[aria-label="编辑极简整页翻译快捷键"]');
        await settle();
        customHotkeyDialogProps.latest?.onCancel?.();
        await settle();
        app.click('[aria-label="编辑极简整页翻译快捷键"]');
        await settle();
        customHotkeyDialogProps.latest?.onUpdateModelValue?.(false);
        await settle();

        // 切换顶部条显示时机 SegmentedControl
        const segButtons = Array.from(app.host.querySelectorAll('[data-testid="whole-page-bar-visibility"] button'));
        expect(segButtons.length).toBe(3);
        app.triggerEvent('[data-testid="whole-page-bar-visibility"] button:nth-child(2)', 'onClick');
        await settle();
        expect(cfg.wholePageTranslateBarVisibility).toBe('always');

        app.reactiveProps.active = false;
        await settle();
        app.change('[data-testid="whole-page-translate-hotkey"]', 'Alt+Shift+T');
        await settle();
        expect(cfg.wholePageTranslateHotkey).toBe('custom');
        app.unmount();
    });
});
