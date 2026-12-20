import {parseHTML} from 'linkedom';
import * as Vue from 'vue';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {ContentScriptContext} from 'wxt/utils/content-script-context';
import {services} from '@/src/core/config/catalog/services';
import {Config, normalizeConfig} from '@/src/core/config/model';
import {
    DEFAULT_WHOLE_PAGE_TRANSLATE_BAR_VISIBILITY,
    DEFAULT_WHOLE_PAGE_TRANSLATE_ENABLED,
    DEFAULT_WHOLE_PAGE_TRANSLATE_ENGINE,
    DEFAULT_WHOLE_PAGE_TRANSLATE_FALLBACK,
    DEFAULT_WHOLE_PAGE_TRANSLATE_HOTKEY,
    WHOLE_PAGE_TRANSLATE_ENGINE_VALUES,
    WHOLE_PAGE_TRANSLATE_FALLBACK_VALUES,
    WHOLE_PAGE_TRANSLATE_HOTKEY_OPTIONS,
    WHOLE_PAGE_TRANSLATE_PROFILE_ID,
    buildGoogleWebTranslateUrl,
    matchesWholePageTranslateHotkey,
    normalizeCustomWholePageTranslateHotkey,
    normalizeWholePageTranslateBarVisibility,
    normalizeWholePageTranslateEnabled,
    normalizeWholePageTranslateEngine,
    normalizeWholePageTranslateFallback,
    normalizeWholePageTranslateHotkey,
    resolveWholePageTranslateHotkey,
    shouldShowWholePageTranslateBar,
    wholePageTranslateHotkeyDisplayName,
} from '@/src/core/config/wholePageTranslate';
import {collectReservedHotkeyOwners, findHotkeyConflict} from '@/src/core/config/hotkeyConflicts';
import {findClickSelectionHotkeyConflict} from '@/src/core/config/clickSelection';
import {buildConfigDiff} from '@/src/core/config/diff';
import {
    detectPageSourceLanguageForBuiltin,
    normalizeBrowserTranslationTag,
    prepareBrowserBuiltinTranslation,
} from '@/src/features/full-page-translation/content/browserBuiltinTranslate';
import {
    changeWholePageBarTargetLanguage,
    dismissWholePageBar,
    getWholePageTranslateBarState,
    openWholePageGoogleWebTranslate,
    resetWholePageBarState,
    retryWholePageBuiltinPreparation,
    setWholePageBarViewMode,
    subscribeWholePageTranslateBarState,
    syncWholePageBarState,
    toggleWholePageReplaceTranslation,
    triggerWholePageFallbackToDefaultService,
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
    ElTooltip: Vue.defineComponent({
        name: 'ElTooltip',
        props: ['content', 'placement', 'teleported', 'trigger', 'showAfter', 'hideAfter', 'enterable', 'popperClass'],
        setup(props, {slots}) {
            return () => Vue.h('span', {
                class: 'el-tooltip-stub',
                'data-placement': props.placement,
                'data-content': props.content,
            }, [slots.default?.(), slots.content?.()]);
        },
    }),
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
    vi.stubGlobal('ShadowRoot', (win as unknown as {ShadowRoot?: unknown}).ShadowRoot ?? class ShadowRoot {});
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

        expect(DEFAULT_WHOLE_PAGE_TRANSLATE_ENGINE).toBe('browser-builtin');
        expect(WHOLE_PAGE_TRANSLATE_ENGINE_VALUES).toEqual(['browser-builtin', 'default-service']);
        expect(normalizeWholePageTranslateEngine('browser-builtin')).toBe('browser-builtin');
        expect(normalizeWholePageTranslateEngine('default-service')).toBe('default-service');
        expect(normalizeWholePageTranslateEngine('unknown')).toBe('browser-builtin');
        expect(normalizeWholePageTranslateEngine(null)).toBe('browser-builtin');

        expect(DEFAULT_WHOLE_PAGE_TRANSLATE_FALLBACK).toBe('prompt-only');
        expect(WHOLE_PAGE_TRANSLATE_FALLBACK_VALUES).toEqual(['prompt-only', 'default-service']);
        expect(normalizeWholePageTranslateFallback('prompt-only')).toBe('prompt-only');
        expect(normalizeWholePageTranslateFallback('default-service')).toBe('default-service');
        expect(normalizeWholePageTranslateFallback('unknown')).toBe('prompt-only');
        expect(normalizeWholePageTranslateFallback(123)).toBe('prompt-only');

        expect(buildGoogleWebTranslateUrl('https://docs.example.com/guide?a=1#top', 'zh-Hans'))
            .toBe('https://translate.google.com/translate?sl=auto&tl=zh-CN&u=https%3A%2F%2Fdocs.example.com%2Fguide%3Fa%3D1%23top');
        expect(buildGoogleWebTranslateUrl('http://example.org/page', 'zh-Hant'))
            .toBe('https://translate.google.com/translate?sl=auto&tl=zh-TW&u=http%3A%2F%2Fexample.org%2Fpage');
        expect(buildGoogleWebTranslateUrl('https://example.org', 'nb'))
            .toBe('https://translate.google.com/translate?sl=auto&tl=no&u=https%3A%2F%2Fexample.org%2F');
        expect(buildGoogleWebTranslateUrl('https://example.org', 'NB'))
            .toBe('https://translate.google.com/translate?sl=auto&tl=no&u=https%3A%2F%2Fexample.org%2F');
        expect(buildGoogleWebTranslateUrl('https://example.org', 'fil'))
            .toBe('https://translate.google.com/translate?sl=auto&tl=tl&u=https%3A%2F%2Fexample.org%2F');
        expect(buildGoogleWebTranslateUrl('https://example.org', 'FIL'))
            .toBe('https://translate.google.com/translate?sl=auto&tl=tl&u=https%3A%2F%2Fexample.org%2F');
        expect(buildGoogleWebTranslateUrl('https://example.org', 'ja'))
            .toBe('https://translate.google.com/translate?sl=auto&tl=ja&u=https%3A%2F%2Fexample.org%2F');

        expect(buildGoogleWebTranslateUrl(null as unknown as string, 'zh-Hans')).toBeNull();
        expect(buildGoogleWebTranslateUrl('https://example.org', null as unknown as string)).toBeNull();
        expect(buildGoogleWebTranslateUrl('   ', 'zh-Hans')).toBeNull();
        expect(buildGoogleWebTranslateUrl('not-a-valid-url', 'zh-Hans')).toBeNull();
        expect(buildGoogleWebTranslateUrl('chrome://extensions', 'zh-Hans')).toBeNull();
        expect(buildGoogleWebTranslateUrl('file:///tmp/index.html', 'zh-Hans')).toBeNull();
        expect(buildGoogleWebTranslateUrl('javascript:alert(1)', 'zh-Hans')).toBeNull();
        expect(buildGoogleWebTranslateUrl('https://translate.google.com/translate?u=a', 'zh-Hans')).toBeNull();
        expect(buildGoogleWebTranslateUrl('https://sub.translate.google.com/page', 'zh-Hans')).toBeNull();
        expect(buildGoogleWebTranslateUrl('https://translate.goog/', 'zh-Hans')).toBeNull();
        expect(buildGoogleWebTranslateUrl('https://example-com.translate.goog/guide', 'zh-Hans')).toBeNull();
        expect(buildGoogleWebTranslateUrl('https://example.org', '')).toBeNull();
        expect(buildGoogleWebTranslateUrl('https://example.org', '   ')).toBeNull();
        expect(buildGoogleWebTranslateUrl('https://example.org', 'auto')).toBeNull();
        expect(buildGoogleWebTranslateUrl('https://example.org', 'AUTO')).toBeNull();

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
            wholePageTranslateEngine: 'default-service',
            wholePageTranslateFallback: 'default-service',
        });
        expect(normalized.wholePageTranslateHotkey).toBe(DEFAULT_WHOLE_PAGE_TRANSLATE_HOTKEY);
        expect(normalized.wholePageTranslateBarVisibility).toBe('always');
        expect(normalized.wholePageTranslateEngine).toBe('default-service');
        expect(normalized.wholePageTranslateFallback).toBe('default-service');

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
        changed.wholePageTranslateEngine = 'default-service';
        changed.wholePageTranslateFallback = 'default-service';
        const diffChanges = buildConfigDiff(base, changed).groups.flatMap((group) => group.changes);
        expect(diffChanges.map((item) => item.key)).toEqual(expect.arrayContaining([
            'wholePageTranslateEnabled',
            'wholePageTranslateHotkey',
            'customWholePageTranslateHotkey',
            'wholePageTranslateBarVisibility',
            'wholePageTranslateEngine',
            'wholePageTranslateFallback',
        ]));
        expect(diffChanges.find((item) => item.key === 'wholePageTranslateEngine')).toMatchObject({
            label: '翻译引擎',
            before: '浏览器内置',
            after: '默认服务',
        });
        expect(diffChanges.find((item) => item.key === 'wholePageTranslateFallback')).toMatchObject({
            label: '不可用时',
            before: '仅提示',
            after: '回退默认',
        });
        expect(diffChanges.find((item) => item.key === 'wholePageTranslateBarVisibility')).toMatchObject({
            label: '顶部翻译条',
            before: '整页模式',
            after: '隐藏',
        });

        const alwaysCfg = new Config();
        alwaysCfg.wholePageTranslateBarVisibility = 'always';
        const alwaysChanges = buildConfigDiff(base, alwaysCfg).groups.flatMap((group) => group.changes);
        expect(alwaysChanges.some((item) => item.key === 'wholePageTranslateBarVisibility' && item.after === '全部全文')).toBe(true);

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

describe('browser built-in translation detection and language pack preparation', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('normalizes BCP-47 tags cleanly including Chinese scripts, underscores, and invalid inputs', () => {
        expect(normalizeBrowserTranslationTag(null as unknown as string)).toBe('');
        expect(normalizeBrowserTranslationTag('')).toBe('');
        expect(normalizeBrowserTranslationTag('   ')).toBe('');
        expect(normalizeBrowserTranslationTag('AUTO')).toBe('auto');
        expect(normalizeBrowserTranslationTag('zh-Hans')).toBe('zh-CN');
        expect(normalizeBrowserTranslationTag('zh')).toBe('zh-CN');
        expect(normalizeBrowserTranslationTag('zh_CN')).toBe('zh-CN');
        expect(normalizeBrowserTranslationTag('zh-Hant')).toBe('zh-TW');
        expect(normalizeBrowserTranslationTag('zh_TW')).toBe('zh-TW');
        expect(normalizeBrowserTranslationTag('---')).toBe('');
        expect(normalizeBrowserTranslationTag('___')).toBe('');
        expect(normalizeBrowserTranslationTag('EN_US')).toBe('en-US');
        expect(normalizeBrowserTranslationTag('JA')).toBe('ja');
    });

    it('detects page source language via documentElement.lang, LanguageDetector, and safe fallbacks', async () => {
        // 1. 优先使用与目标语言主语种不同的 documentElement.lang
        const frDoc = parseHTML('<html lang="fr_FR"><body>Bonjour tout le monde</body></html>').document as unknown as Document;
        expect(await detectPageSourceLanguageForBuiltin('zh-Hans', frDoc)).toBe('fr-FR');

        // 2. html lang 与目标语种相同或为 auto/und 时回退检测器或默认语种
        const sameLangDoc = parseHTML('<html lang="en-US"><body>Hello world</body></html>').document as unknown as Document;
        expect(await detectPageSourceLanguageForBuiltin('en', sameLangDoc, {})).toBe('zh-CN');
        const autoLangDoc = parseHTML('<html lang="auto"><body></body></html>').document as unknown as Document;
        expect(await detectPageSourceLanguageForBuiltin('zh-Hans', autoLangDoc, {})).toBe('en');
        const undLangDoc = parseHTML('<html lang="und"><body></body></html>').document as unknown as Document;
        expect(await detectPageSourceLanguageForBuiltin('', undLangDoc, {})).toBe('en');

        // 3. 缺省 doc 时使用全局 document，且当全局 document 为 undefined 时仍安全回退
        vi.stubGlobal('document', frDoc);
        expect(await detectPageSourceLanguageForBuiltin('zh-Hans')).toBe('fr-FR');
        vi.stubGlobal('document', undefined);
        expect(await detectPageSourceLanguageForBuiltin('en')).toBe('zh-CN');

        // 4. LanguageDetector 路径：从 globalThis 读取、不可用状态、空文本、各种无效检测结果、低置信度、成功与销毁异常
        const sampleDoc = parseHTML('<html><body><p>こんにちは世界</p></body></html>').document as unknown as Document;
        const destroyOk = vi.fn();
        vi.stubGlobal('LanguageDetector', {
            availability: vi.fn(async () => 'available'),
            create: vi.fn(async () => ({
                detect: vi.fn(async () => [{detectedLanguage: 'ja'}]),
                destroy: destroyOk,
            })),
        });
        expect(await detectPageSourceLanguageForBuiltin('zh-Hans', sampleDoc)).toBe('ja');
        expect(destroyOk).toHaveBeenCalledOnce();

        // 缺少 createTreeWalker 时回退 textContent，且不触发 body.innerText 同步布局；destroy 抛错静默忽略
        const innerTextGetter = vi.fn(() => 'SHOULD_NOT_READ');
        const fallbackDoc = {
            documentElement: {lang: ''},
            body: Object.defineProperty({textContent: 'Guten Tag Welt'}, 'innerText', {get: innerTextGetter}),
        } as unknown as Document;
        expect(await detectPageSourceLanguageForBuiltin('zh-Hans', fallbackDoc, {
            availability: async () => 'available',
            create: async () => ({
                detect: async () => [{detectedLanguage: 'de', confidence: 0.95}],
                destroy: () => { throw new Error('destroy boom'); },
            }),
        })).toBe('de');
        expect(innerTextGetter).not.toHaveBeenCalled();

        // 真实 DOM 下优先使用有界 TreeWalker 并跳过 script/style/hidden 与纯空白文本，不触碰 body.innerText
        const filteredDoc = parseHTML('<html><body><script>ignore script</script><style>ignore style</style><p hidden>ignore hidden</p><p>   </p><p>Bonjour monde</p></body></html>').document as unknown as Document;
        const detectSpy = vi.fn(async () => [{detectedLanguage: 'fr', confidence: 0.99}]);
        expect(await detectPageSourceLanguageForBuiltin('zh-Hans', filteredDoc, {
            availability: async () => 'available',
            create: async () => ({detect: detectSpy}),
        })).toBe('fr');
        expect(detectSpy).toHaveBeenCalledWith('Bonjour monde');

        // 仅含脚本/隐藏节点时样本为空，不创建 detector 实例
        const emptySampleDoc = parseHTML('<html><body><script>ignore</script></body></html>').document as unknown as Document;
        const createEmpty = vi.fn();
        expect(await detectPageSourceLanguageForBuiltin('zh-Hans', emptySampleDoc, {
            availability: async () => 'available',
            create: createEmpty,
        })).toBe('en');
        expect(createEmpty).not.toHaveBeenCalled();

        // availability !== 'available' -> 不调用 create
        const createNever = vi.fn();
        expect(await detectPageSourceLanguageForBuiltin('zh-Hans', sampleDoc, {
            availability: async () => 'downloadable',
            create: createNever,
        })).toBe('en');
        expect(createNever).not.toHaveBeenCalled();

        // create 返回 undefined 或 detect 返回异常/空/非法/同语种/低置信度结果 -> 安全回退
        expect(await detectPageSourceLanguageForBuiltin('zh-Hans', sampleDoc, {
            availability: async () => 'available',
            create: async () => undefined as never,
        })).toBe('en');

        const badDetections: unknown[] = [
            null,
            [],
            [null],
            [[]],
            [{}],
            [{detectedLanguage: '---'}],
            [{detectedLanguage: 'auto'}],
            [{detectedLanguage: 'und'}],
            [{detectedLanguage: 'de', confidence: 'high'}],
            [{detectedLanguage: 'de', confidence: Number.NaN}],
            [{detectedLanguage: 'de', confidence: 0.1}],
            [{detectedLanguage: 'zh-TW', confidence: 0.99}],
        ];
        for (const bad of badDetections) {
            expect(await detectPageSourceLanguageForBuiltin('zh-Hans', sampleDoc, {
                availability: async () => 'available',
                create: async () => ({detect: async () => bad}),
            })).toBe('en');
        }

        // body 缺失或文本为 null 时不触发 detector，缺少 create 的 detectorApi 亦安全跳过
        const noBodyDoc = {documentElement: {lang: ''}} as unknown as Document;
        const availSpy = vi.fn(async () => 'available');
        expect(await detectPageSourceLanguageForBuiltin('zh-Hans', noBodyDoc, {
            availability: availSpy,
            create: async () => ({detect: async () => [{detectedLanguage: 'ja', confidence: 0.9}]}),
        })).toBe('en');
        expect(availSpy).not.toHaveBeenCalled();

        const nullTextDoc = {body: {innerText: undefined, textContent: null}} as unknown as Document;
        expect(await detectPageSourceLanguageForBuiltin('zh-Hans', nullTextDoc, {
            availability: availSpy,
            create: async () => ({detect: async () => []}),
        })).toBe('en');
        expect(await detectPageSourceLanguageForBuiltin('zh-Hans', sampleDoc, {
            availability: availSpy,
        })).toBe('en');
        expect(availSpy).not.toHaveBeenCalled();

        // detector 抛错时静默回退
        expect(await detectPageSourceLanguageForBuiltin('en', sampleDoc, {
            availability: async () => { throw new Error('detector error'); },
            create: async () => ({detect: async () => []}),
        })).toBe('zh-CN');
    });

    it('prepares browser built-in translation across unsupported, offscreen, available, downloadable, and error branches', async () => {
        const doc = parseHTML('<html lang="en"><body>Hello world</body></html>').document as unknown as Document;

        // 默认无 Translator 且未显式启用离屏透传 -> unsupported-browser
        expect(await prepareBrowserBuiltinTranslation('zh-Hans')).toEqual({status: 'unsupported-browser'});
        expect(await prepareBrowserBuiltinTranslation('zh-Hans', undefined, {
            globalObj: {} as unknown as typeof globalThis,
        })).toEqual({status: 'unsupported-browser'});
        expect(await prepareBrowserBuiltinTranslation('zh-Hans', undefined, {
            globalObj: null as unknown as typeof globalThis,
            supportsOffscreenBrowserTranslation: false,
        })).toEqual({status: 'unsupported-browser'});
        expect(await prepareBrowserBuiltinTranslation('zh-Hans', undefined, {
            globalObj: 'not-an-object' as unknown as typeof globalThis,
            supportsOffscreenBrowserTranslation: false,
        })).toEqual({status: 'unsupported-browser'});
        expect(await prepareBrowserBuiltinTranslation('zh-Hans', undefined, {
            globalObj: [] as unknown as typeof globalThis,
            supportsOffscreenBrowserTranslation: false,
        })).toEqual({status: 'unsupported-browser'});
        expect(await prepareBrowserBuiltinTranslation('zh-Hans', undefined, {
            globalObj: {Translator: 'not-a-namespace'} as unknown as typeof globalThis,
            supportsOffscreenBrowserTranslation: false,
        })).toEqual({status: 'unsupported-browser'});
        expect(await prepareBrowserBuiltinTranslation('zh-Hans', undefined, {
            globalObj: {Translator: []} as unknown as typeof globalThis,
            supportsOffscreenBrowserTranslation: false,
        })).toEqual({status: 'unsupported-browser'});
        expect(await prepareBrowserBuiltinTranslation('zh-Hans', undefined, {
            globalObj: {Translator: null} as unknown as typeof globalThis,
            supportsOffscreenBrowserTranslation: false,
        })).toEqual({status: 'unsupported-browser'});
        expect(await prepareBrowserBuiltinTranslation('zh-Hans', undefined, {
            globalObj: {Translator: {availability: vi.fn()}} as unknown as typeof globalThis,
            supportsOffscreenBrowserTranslation: false,
        })).toEqual({status: 'unsupported-browser'});
        expect(await prepareBrowserBuiltinTranslation('zh-Hans', undefined, {
            globalObj: {Translator: {create: vi.fn()}} as unknown as typeof globalThis,
            supportsOffscreenBrowserTranslation: false,
        })).toEqual({status: 'unsupported-browser'});

        // 非法或 auto 目标语言 -> unsupported-language
        expect(await prepareBrowserBuiltinTranslation('', undefined, {
            globalObj: {} as unknown as typeof globalThis,
            supportsOffscreenBrowserTranslation: true,
        })).toEqual({status: 'unsupported-language'});
        expect(await prepareBrowserBuiltinTranslation('auto', undefined, {
            globalObj: {} as unknown as typeof globalThis,
            supportsOffscreenBrowserTranslation: true,
        })).toEqual({status: 'unsupported-language'});

        // 页面未暴露 Translator 但扩展支持离屏内置翻译 -> 直接放行 ready
        expect(await prepareBrowserBuiltinTranslation('zh-Hans', undefined, {
            globalObj: {} as unknown as typeof globalThis,
            supportsOffscreenBrowserTranslation: true,
        })).toEqual({status: 'ready'});

        // WebIDL 函数/类构造器形态的 Translator 与 LanguageDetector（真实 Chrome 138+ / Edge 148+ 运行时）
        const webidlAvailability = vi.fn(async () => 'available');
        class MockWebIdlTranslator {
            static availability = webidlAvailability;
            static create = vi.fn();
        }
        class MockWebIdlLanguageDetector {
            static availability = vi.fn(async () => 'available');
            static create = vi.fn(async () => ({
                detect: vi.fn(async () => [{detectedLanguage: 'ja', confidence: 0.96}]),
                destroy: vi.fn(),
            }));
        }
        const noLangDoc = parseHTML('<html><body>こんにちは世界</body></html>').document as unknown as Document;
        expect(typeof MockWebIdlTranslator).toBe('function');
        expect(typeof MockWebIdlLanguageDetector).toBe('function');
        expect(await prepareBrowserBuiltinTranslation('zh-Hans', undefined, {
            doc: noLangDoc,
            globalObj: {
                Translator: MockWebIdlTranslator,
                LanguageDetector: MockWebIdlLanguageDetector,
            } as unknown as typeof globalThis,
        })).toEqual({status: 'ready'});
        expect(webidlAvailability).toHaveBeenCalledWith({
            sourceLanguage: 'ja',
            targetLanguage: 'zh-CN',
        });

        // available -> ready
        expect(await prepareBrowserBuiltinTranslation('zh-Hans', undefined, {
            doc,
            supportsOffscreenBrowserTranslation: false,
            globalObj: {
                Translator: {
                    availability: vi.fn(async () => 'available'),
                    create: vi.fn(),
                },
            } as unknown as typeof globalThis,
        })).toEqual({status: 'ready'});

        // unavailable -> unsupported-language
        expect(await prepareBrowserBuiltinTranslation('zh-Hans', undefined, {
            doc,
            supportsOffscreenBrowserTranslation: false,
            globalObj: {
                Translator: {
                    availability: vi.fn(async () => 'unavailable'),
                    create: vi.fn(),
                },
            } as unknown as typeof globalThis,
        })).toEqual({status: 'unsupported-language'});

        // downloadable -> 上报各种 progress 比例形态并在完成后 destroy()
        const progressValues: number[] = [];
        const destroySpy = vi.fn();
        const downloadableRes = await prepareBrowserBuiltinTranslation(
            'zh-Hans',
            (pct) => progressValues.push(pct),
            {
                doc,
                supportsOffscreenBrowserTranslation: false,
                globalObj: {
                    Translator: {
                        availability: vi.fn(async () => 'downloadable'),
                        create: vi.fn(async (opts: {monitor?: (m: any) => void}) => {
                            opts.monitor?.({
                                addEventListener: (_type: string, cb: (ev: any) => void) => {
                                    cb(undefined);
                                    cb({loaded: 0.4, total: 1});
                                    cb({loaded: 65, total: 1});
                                    cb({loaded: 30, total: 60});
                                    cb({loaded: 0.8, total: 0});
                                    cb({loaded: Number.NaN, total: 1});
                                },
                            });
                            return {destroy: destroySpy};
                        }),
                    },
                } as unknown as typeof globalThis,
            },
        );
        expect(downloadableRes).toEqual({status: 'ready'});
        expect(destroySpy).toHaveBeenCalledOnce();
        expect(progressValues).toEqual([0, 0, 40, 65, 50, 80, 0, 100]);

        // downloading 态（无 onProgress、monitor 缺 addEventListener、正常触发进度事件且 instance 无 destroy）
        expect(await prepareBrowserBuiltinTranslation('zh-Hant', undefined, {
            doc,
            supportsOffscreenBrowserTranslation: false,
            globalObj: {
                Translator: {
                    availability: vi.fn(async () => 'downloading'),
                    create: vi.fn(async (opts: {monitor?: (m: any) => void}) => {
                        opts.monitor?.(undefined);
                        opts.monitor?.({});
                        opts.monitor?.({
                            addEventListener: (_type: string, cb: (ev: any) => void) => {
                                cb({loaded: 0.5, total: 1});
                            },
                        });
                        return {};
                    }),
                },
            } as unknown as typeof globalThis,
        })).toEqual({status: 'ready'});

        // 未知 availability 状态 -> preparation-failed
        expect(await prepareBrowserBuiltinTranslation('zh-Hans', undefined, {
            doc,
            supportsOffscreenBrowserTranslation: false,
            globalObj: {
                Translator: {
                    availability: vi.fn(async () => 'unexpected-state'),
                    create: vi.fn(),
                },
            } as unknown as typeof globalThis,
        })).toEqual({status: 'preparation-failed'});

        // availability / create 抛错 -> preparation-failed
        expect(await prepareBrowserBuiltinTranslation('zh-Hans', undefined, {
            doc,
            supportsOffscreenBrowserTranslation: false,
            globalObj: {
                Translator: {
                    availability: vi.fn(async () => { throw new Error('boom'); }),
                    create: vi.fn(),
                },
            } as unknown as typeof globalThis,
        })).toEqual({status: 'preparation-failed'});
    });
});

describe('whole-page translate state machine', () => {
    beforeEach(() => {
        resetWholePageBarState('zh-Hans');
    });

    function createPorts(overrides: Partial<WholePageTranslateActionPorts> = {}) {
        let active = false;
        let sessionId = 0;
        let configState: {
            on: boolean;
            to: string;
            wholePageTranslateBarVisibility: 'mode-only' | 'always' | 'off';
            wholePageTranslateEngine?: 'browser-builtin' | 'default-service';
            wholePageTranslateFallback?: 'prompt-only' | 'default-service';
        } = {
            on: true,
            to: 'zh-Hans',
            wholePageTranslateBarVisibility: 'mode-only',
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

    it('orchestrates browser-builtin preparation, progress, prompt-only vs default-service fallback, race cancellation, retry, and Google Web Translate', async () => {
        // 1. browser-builtin ready -> 使用 services.chromeTranslator 启动会话
        let progressCb: ((pct: number) => void) | undefined;
        let resolvePrepare!: (res: {status: 'ready' | 'unsupported-browser' | 'unsupported-language' | 'preparation-failed'}) => void;
        const prepareMock = vi.fn((_target: string, onProgress?: (pct: number) => void) => {
            progressCb = onProgress;
            return new Promise<{status: 'ready' | 'unsupported-browser' | 'unsupported-language' | 'preparation-failed'}>((resolve) => {
                resolvePrepare = resolve;
            });
        });
        const harness = createPorts({prepareBrowserBuiltin: prepareMock});
        harness.setConfig({wholePageTranslateEngine: 'browser-builtin', wholePageTranslateFallback: 'prompt-only'});

        expect(toggleWholePageReplaceTranslation(harness.ports)).toBe(true);
        expect(harness.ports.startFullPage).not.toHaveBeenCalled();

        // 下载进度上报（含正常值、NaN 归零、超 100 夹紧）以及 syncWholePageBarState 保持显示
        progressCb?.(42.6);
        expect(getWholePageTranslateBarState()).toMatchObject({
            visible: true,
            modeActive: true,
            activeEngine: 'browser-builtin',
            builtinStatus: 'downloading',
            downloadPercent: 43,
            fullPageActive: false,
        });
        syncWholePageBarState(
            {active: false, sessionId: 0},
            {sessionId: null},
            {on: true, to: 'zh-Hans', wholePageTranslateBarVisibility: 'off', wholePageTranslateEngine: 'browser-builtin'},
        );
        expect(getWholePageTranslateBarState()).toMatchObject({
            visible: true,
            modeActive: true,
            builtinStatus: 'downloading',
            downloadPercent: 43,
        });
        progressCb?.(Number.NaN);
        expect(getWholePageTranslateBarState().downloadPercent).toBe(0);
        progressCb?.(180);
        expect(getWholePageTranslateBarState().downloadPercent).toBe(100);

        // 在 ready 落定前若外部已启动全文翻译，先 restoreOriginal 再用 chromeTranslator 启动
        harness.setActive(true, 8);
        resolvePrepare({status: 'ready'});
        await Promise.resolve();
        await Promise.resolve();
        expect(harness.ports.restoreOriginal).toHaveBeenCalledTimes(1);
        expect(harness.ports.startFullPage).toHaveBeenCalledWith({
            displayMode: 'single',
            scope: 'all',
            fullPageMode: 'viewport',
            targetLanguage: 'zh-Hans',
            service: services.chromeTranslator,
            profileId: WHOLE_PAGE_TRANSLATE_PROFILE_ID,
        });
        expect(getWholePageTranslateBarState()).toMatchObject({
            visible: true,
            modeActive: true,
            activeEngine: 'browser-builtin',
            builtinStatus: 'ready',
            downloadPercent: null,
        });

        // syncWholePageBarState 根据 sessionConfig.service 准确同步引擎与状态
        syncWholePageBarState(
            {active: true, sessionId: 9},
            {sessionId: 9, translationConfig: {profileId: WHOLE_PAGE_TRANSLATE_PROFILE_ID, displayMode: 'single', targetLanguage: 'zh-Hans', service: services.chromeTranslator} as never},
            {on: true, to: 'zh-Hans', wholePageTranslateBarVisibility: 'mode-only'},
        );
        expect(getWholePageTranslateBarState()).toMatchObject({activeEngine: 'browser-builtin', builtinStatus: 'ready'});
        syncWholePageBarState(
            {active: true, sessionId: 10},
            {sessionId: 10, translationConfig: {profileId: WHOLE_PAGE_TRANSLATE_PROFILE_ID, displayMode: 'single', targetLanguage: 'zh-Hans', service: 'google'} as never},
            {on: true, to: 'zh-Hans', wholePageTranslateBarVisibility: 'mode-only'},
        );
        expect(getWholePageTranslateBarState()).toMatchObject({activeEngine: 'default-service', builtinStatus: 'idle'});

        // 2. prompt-only 策略下 unsupported-browser / unsupported-language / preparation-failed 均绝不调用 startFullPage
        for (const blockedStatus of ['unsupported-browser', 'unsupported-language', 'preparation-failed'] as const) {
            resetWholePageBarState('zh-Hans');
            const blockedHarness = createPorts({
                prepareBrowserBuiltin: vi.fn(async () => ({status: blockedStatus})),
            });
            blockedHarness.setConfig({
                wholePageTranslateBarVisibility: 'off',
                wholePageTranslateEngine: 'browser-builtin',
                wholePageTranslateFallback: 'prompt-only',
            });
            expect(toggleWholePageReplaceTranslation(blockedHarness.ports)).toBe(true);
            await Promise.resolve();
            await Promise.resolve();
            expect(blockedHarness.ports.startFullPage).not.toHaveBeenCalled();
            expect(getWholePageTranslateBarState()).toMatchObject({
                visible: true,
                modeActive: true,
                viewMode: 'original',
                activeEngine: 'browser-builtin',
                builtinStatus: blockedStatus,
                downloadPercent: null,
            });
        }

        // 3. default-service 回退策略自动启动默认服务（含落定时已有活跃会话需先 restoreOriginal）
        resetWholePageBarState('zh-Hans');
        const fallbackHarness = createPorts({
            prepareBrowserBuiltin: vi.fn(async () => ({status: 'unsupported-browser' as const})),
        });
        fallbackHarness.setConfig({
            wholePageTranslateEngine: 'browser-builtin',
            wholePageTranslateFallback: 'default-service',
        });
        expect(toggleWholePageReplaceTranslation(fallbackHarness.ports)).toBe(true);
        fallbackHarness.setActive(true, 12);
        await Promise.resolve();
        await Promise.resolve();
        expect(fallbackHarness.ports.restoreOriginal).toHaveBeenCalledTimes(1);
        expect(fallbackHarness.ports.startFullPage).toHaveBeenCalledWith({
            displayMode: 'single',
            scope: 'all',
            fullPageMode: 'viewport',
            targetLanguage: 'zh-Hans',
            profileId: WHOLE_PAGE_TRANSLATE_PROFILE_ID,
        });
        expect(getWholePageTranslateBarState()).toMatchObject({
            activeEngine: 'default-service',
            builtinStatus: 'idle',
            fullPageActive: true,
        });

        // 未处于活跃态时的自动回退分支（无需 restoreOriginal）
        resetWholePageBarState('zh-Hans');
        const cleanFallbackHarness = createPorts({
            prepareBrowserBuiltin: vi.fn(async () => ({status: 'unsupported-language' as const})),
        });
        cleanFallbackHarness.setConfig({
            wholePageTranslateEngine: 'browser-builtin',
            wholePageTranslateFallback: 'default-service',
        });
        toggleWholePageReplaceTranslation(cleanFallbackHarness.ports);
        await Promise.resolve();
        await Promise.resolve();
        expect(cleanFallbackHarness.ports.restoreOriginal).not.toHaveBeenCalled();
        expect(cleanFallbackHarness.ports.startFullPage).toHaveBeenCalledTimes(1);

        // 4. prepareBrowserBuiltin 同步抛错与异步拒绝 -> preparation-failed
        resetWholePageBarState('zh-Hans');
        const syncThrowHarness = createPorts({
            prepareBrowserBuiltin: vi.fn(() => { throw new Error('sync fail'); }),
        });
        syncThrowHarness.setConfig({wholePageTranslateEngine: 'browser-builtin', wholePageTranslateFallback: 'prompt-only'});
        expect(toggleWholePageReplaceTranslation(syncThrowHarness.ports)).toBe(true);
        expect(getWholePageTranslateBarState().builtinStatus).toBe('preparation-failed');

        resetWholePageBarState('zh-Hans');
        const asyncRejectHarness = createPorts({
            prepareBrowserBuiltin: vi.fn(async () => { throw new Error('async fail'); }),
        });
        asyncRejectHarness.setConfig({wholePageTranslateEngine: 'browser-builtin', wholePageTranslateFallback: 'prompt-only'});
        expect(toggleWholePageReplaceTranslation(asyncRejectHarness.ports)).toBe(true);
        await Promise.resolve();
        await Promise.resolve();
        expect(getWholePageTranslateBarState().builtinStatus).toBe('preparation-failed');

        // 5. engine === 'default-service' 跳过 prepareBrowserBuiltin 直接启动默认服务
        resetWholePageBarState('zh-Hans');
        const skipPrepare = vi.fn();
        const defaultEngineHarness = createPorts({prepareBrowserBuiltin: skipPrepare});
        defaultEngineHarness.setConfig({wholePageTranslateEngine: 'default-service'});
        expect(toggleWholePageReplaceTranslation(defaultEngineHarness.ports)).toBe(true);
        expect(skipPrepare).not.toHaveBeenCalled();
        expect(getWholePageTranslateBarState().activeEngine).toBe('default-service');

        // 6. requestToken 竞态取消：dismiss / original / re-toggle / language-change / config.on=false
        resetWholePageBarState('zh-Hans');
        let staleProgress!: (pct: number) => void;
        let staleResolve!: (res: {status: 'ready'}) => void;
        const raceHarness = createPorts({
            prepareBrowserBuiltin: vi.fn((_lang, onProgress) => {
                staleProgress = onProgress!;
                return new Promise<{status: 'ready'}>((resolve) => { staleResolve = resolve; });
            }),
        });
        raceHarness.setConfig({wholePageTranslateEngine: 'browser-builtin', wholePageTranslateFallback: 'prompt-only'});
        toggleWholePageReplaceTranslation(raceHarness.ports);
        dismissWholePageBar();
        staleProgress(50);
        staleResolve({status: 'ready'});
        await Promise.resolve();
        await Promise.resolve();
        expect(raceHarness.ports.startFullPage).not.toHaveBeenCalled();

        // config.on 关闭后，在途进度与完成回调均被忽略
        resetWholePageBarState('zh-Hans');
        toggleWholePageReplaceTranslation(raceHarness.ports);
        raceHarness.setConfig({on: false});
        staleProgress(60);
        staleResolve({status: 'ready'});
        await Promise.resolve();
        await Promise.resolve();
        expect(raceHarness.ports.startFullPage).not.toHaveBeenCalled();

        // 阻塞态下切换目标语言（含相同语言与新语言）都会重新准备，且不额外调 restoreOriginal
        resetWholePageBarState('zh-Hans');
        const blockedLangPrepare = vi.fn(async () => ({status: 'unsupported-language' as const}));
        const blockedLangHarness = createPorts({prepareBrowserBuiltin: blockedLangPrepare});
        blockedLangHarness.setConfig({wholePageTranslateEngine: 'browser-builtin', wholePageTranslateFallback: 'prompt-only'});
        toggleWholePageReplaceTranslation(blockedLangHarness.ports);
        await Promise.resolve();
        await Promise.resolve();
        expect(changeWholePageBarTargetLanguage('zh-Hans', blockedLangHarness.ports)).toBe(true);
        expect(changeWholePageBarTargetLanguage('ja', blockedLangHarness.ports)).toBe(true);
        await Promise.resolve();
        await Promise.resolve();
        expect(blockedLangPrepare).toHaveBeenCalledTimes(3);
        expect(blockedLangHarness.ports.restoreOriginal).not.toHaveBeenCalled();

        // 7. triggerWholePageFallbackToDefaultService & retryWholePageBuiltinPreparation
        const actionHarness = createPorts({
            prepareBrowserBuiltin: vi.fn(async () => ({status: 'ready' as const})),
        });
        actionHarness.setConfig({on: false});
        expect(triggerWholePageFallbackToDefaultService(actionHarness.ports)).toBe(false);
        expect(retryWholePageBuiltinPreparation(actionHarness.ports)).toBe(false);

        actionHarness.setConfig({on: true, to: 'zh-Hans', wholePageTranslateEngine: 'default-service'});
        expect(triggerWholePageFallbackToDefaultService(actionHarness.ports)).toBe(true);
        expect(getWholePageTranslateBarState()).toMatchObject({activeEngine: 'default-service', viewMode: 'single', targetLanguage: 'ja'});

        // 活跃双语态 + modeActive=false 分支：fallback 与 retry 均先 restoreOriginal 并沿用 bilingual 与 config.to
        syncWholePageBarState(
            {active: true, sessionId: 30},
            {sessionId: 30, translationConfig: {displayMode: 'bilingual', targetLanguage: 'fr'} as never},
            {on: true, to: 'ko', wholePageTranslateBarVisibility: 'always'},
        );
        actionHarness.setConfig({to: 'ko'});
        actionHarness.setActive(true, 30);
        expect(triggerWholePageFallbackToDefaultService(actionHarness.ports)).toBe(true);
        expect(actionHarness.ports.restoreOriginal).toHaveBeenCalled();
        expect(actionHarness.ports.startFullPage).toHaveBeenLastCalledWith(expect.objectContaining({
            displayMode: 'bilingual',
            targetLanguage: 'ko',
        }));

        // retryWholePageBuiltinPreparation 在活跃态与非活跃态均可强制使用 browser-builtin
        syncWholePageBarState(
            {active: true, sessionId: 35},
            {sessionId: 35, translationConfig: {displayMode: 'bilingual', targetLanguage: 'de'} as never},
            {on: true, to: 'es', wholePageTranslateBarVisibility: 'always'},
        );
        actionHarness.setConfig({to: 'es'});
        actionHarness.setActive(true, 35);
        expect(retryWholePageBuiltinPreparation(actionHarness.ports)).toBe(true);
        await Promise.resolve();
        await Promise.resolve();
        expect(actionHarness.ports.startFullPage).toHaveBeenLastCalledWith(expect.objectContaining({
            displayMode: 'bilingual',
            targetLanguage: 'es',
            service: services.chromeTranslator,
        }));

        resetWholePageBarState('ja');
        const retryIdleHarness = createPorts({
            prepareBrowserBuiltin: vi.fn(async () => ({status: 'ready' as const})),
        });
        retryIdleHarness.setConfig({on: true, to: 'ja'});
        expect(retryWholePageBuiltinPreparation(retryIdleHarness.ports)).toBe(true);
        await Promise.resolve();
        await Promise.resolve();
        expect(retryIdleHarness.ports.restoreOriginal).not.toHaveBeenCalled();

        // 8. openWholePageGoogleWebTranslate 全分支
        const openExternalUrl = vi.fn();
        expect(openWholePageGoogleWebTranslate({
            getConfig: () => ({on: false, to: 'zh-Hans', wholePageTranslateBarVisibility: 'mode-only'}),
            getCurrentPageUrl: () => 'https://example.com/a',
            openExternalUrl,
        })).toBe(false);
        expect(openWholePageGoogleWebTranslate({
            getConfig: () => ({on: true, to: 'zh-Hans', wholePageTranslateBarVisibility: 'mode-only'}),
            getCurrentPageUrl: () => 'chrome://extensions',
            openExternalUrl,
        })).toBe(false);
        expect(openWholePageGoogleWebTranslate({
            getConfig: () => ({on: true, to: 'zh-Hans', wholePageTranslateBarVisibility: 'mode-only'}),
            getCurrentPageUrl: () => 'https://example.com/a',
            openExternalUrl,
        })).toBe(true);
        expect(openExternalUrl).toHaveBeenCalledWith(
            'https://translate.google.com/translate?sl=auto&tl=ja&u=https%3A%2F%2Fexample.com%2Fa',
        );

        // modeActive=false 时使用 config.to，省略 getCurrentPageUrl 与 openExternalUrl 时走 window.location.href 与 window.open
        resetWholePageBarState();
        // 活跃态同语言切换返回 false；非活跃但 viewMode 仍为 single 时切换语言会先 restoreOriginal
        const activeSameLangHarness = createPorts();
        toggleWholePageReplaceTranslation(activeSameLangHarness.ports);
        expect(changeWholePageBarTargetLanguage('zh-Hans', activeSameLangHarness.ports)).toBe(false);
        activeSameLangHarness.setActive(false);
        expect(changeWholePageBarTargetLanguage('fr', activeSameLangHarness.ports)).toBe(true);
        expect(activeSameLangHarness.ports.restoreOriginal).toHaveBeenCalledTimes(1);

        resetWholePageBarState('zh-Hans');
        const winOpenSpy = vi.fn();
        vi.stubGlobal('window', {location: {href: 'https://example.org/docs'}, open: winOpenSpy});
        expect(openWholePageGoogleWebTranslate({
            getConfig: () => ({on: true, to: 'zh-Hant', wholePageTranslateBarVisibility: 'mode-only'}),
        })).toBe(true);
        expect(winOpenSpy).toHaveBeenCalledWith(
            'https://translate.google.com/translate?sl=auto&tl=zh-TW&u=https%3A%2F%2Fexample.org%2Fdocs',
            '_blank',
            'noopener,noreferrer',
        );
        vi.stubGlobal('window', {location: {href: 'https://example.org/docs'}});
        expect(openWholePageGoogleWebTranslate({
            getConfig: () => ({on: true, to: 'zh-Hant', wholePageTranslateBarVisibility: 'mode-only'}),
        })).toBe(false);
        vi.stubGlobal('window', undefined);
        expect(openWholePageGoogleWebTranslate({
            getConfig: () => ({on: true, to: 'zh-Hant', wholePageTranslateBarVisibility: 'mode-only'}),
        })).toBe(false);
        vi.unstubAllGlobals();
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
        configStoreMocks.config.wholePageTranslateEngine = 'default-service';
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

        // browser-builtin 异步准备结果变为可见后也会触发惰性挂载
        unmountWholePageTranslateBar();
        configStoreMocks.config.wholePageTranslateEngine = 'browser-builtin';
        mountWholePageTranslateBar(ctx);
        expect(triggerWholePageReplaceTranslation()).toBe(true);
        await settle();
        expect(shadowUiMock.createVueShadowUi).toHaveBeenCalledTimes(2);
        configStoreMocks.config.wholePageTranslateEngine = 'default-service';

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
        expect(shadowUiMock.createVueShadowUi).toHaveBeenCalledTimes(2);

        shadowHost.remove();
        configStoreMocks.emit({theme: 'dark'});
        await settle();
        expect(remove).toHaveBeenCalledTimes(2);
        expect(shadowUiMock.createVueShadowUi).toHaveBeenCalledTimes(3);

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

        const winOpenSpy = vi.fn();
        (window as unknown as {open: unknown}).open = winOpenSpy;
        configStoreMocks.config.wholePageTranslateEngine = 'default-service';

        runtimeMocks.isFullPageTranslationActive.mockReturnValue(true);
        runtimeMocks.getFullPageTranslationSessionId.mockReturnValue(5);
        progressMocks.emit({active: true, sessionId: 5, running: 2, queued: 1, failed: 0, retryable: 0});
        syncWholePageBarState(
            {active: true, sessionId: 5},
            {sessionId: 5, translationConfig: {profileId: WHOLE_PAGE_TRANSLATE_PROFILE_ID, displayMode: 'single', targetLanguage: 'zh-Hans', service: services.chromeTranslator} as never},
            {on: true, to: 'zh-Hans', wholePageTranslateBarVisibility: 'mode-only'},
        );

        const WholePageTranslateBar = (await import('@/src/features/full-page-translation/ui/WholePageTranslateBar.vue')).default;
        const app = createMountedTestApp(WholePageTranslateBar);
        await settle();

        expect(app.host.querySelector('[data-testid="whole-page-translate-bar"]')).not.toBeNull();
        expect(app.host.textContent).toContain('正在翻译网页');
        const engineBadge = app.host.querySelector('[data-testid="whole-page-bar-engine"]')!;
        expect(engineBadge.textContent?.trim()).toBe('浏览器内置');
        expect(engineBadge.className).toContain('is-builtin');

        // 正常模式下 Google 网页翻译按钮为纯图标圆形按钮（保留 aria-label / title），可点击打开代理页
        const normalGoogleWebBtn = app.host.querySelector('[data-testid="whole-page-bar-google-web"]')!;
        expect(normalGoogleWebBtn).not.toBeNull();
        expect(normalGoogleWebBtn.className).toContain('fr-wpb-icon-btn');
        expect(normalGoogleWebBtn.textContent?.trim()).toBe('');
        expect(normalGoogleWebBtn.getAttribute('aria-label')).toBe('Google 网页');
        expect(normalGoogleWebBtn.getAttribute('title')).toBe('Google 网页');
        app.click('[data-testid="whole-page-bar-google-web"]');
        expect(winOpenSpy).toHaveBeenCalledWith(
            'https://translate.google.com/translate?sl=auto&tl=zh-CN&u=https%3A%2F%2Fdocs.example.com%2Fguide',
            '_blank',
            'noopener,noreferrer',
        );

        // 切换到默认服务引擎时引擎徽标切换为「默认服务」且移除 is-builtin
        syncWholePageBarState(
            {active: true, sessionId: 5},
            {sessionId: 5, translationConfig: {profileId: WHOLE_PAGE_TRANSLATE_PROFILE_ID, displayMode: 'single', targetLanguage: 'zh-Hans', service: 'google'} as never},
            {on: true, to: 'zh-Hans', wholePageTranslateBarVisibility: 'mode-only'},
        );
        await settle();
        expect(app.host.querySelector('[data-testid="whole-page-bar-engine"]')?.textContent?.trim()).toBe('默认服务');
        expect(app.host.querySelector('[data-testid="whole-page-bar-engine"]')?.className).not.toContain('is-builtin');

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
        // 正常已翻译态仅显示勾选点 + 引擎徽标，状态文案通过 sr-only 与 title 暴露
        expect(app.host.querySelector('.fr-wpb-status-text')).toBeNull();
        expect(app.host.querySelector('.fr-wpb-brand .fr-wpb-sr-only')?.textContent?.trim()).toBe('已翻译网页');
        expect(app.host.querySelector('[data-testid="whole-page-bar-engine"]')?.getAttribute('title')).toBe('已翻译网页');
        const barEl = app.host.querySelector('[data-testid="whole-page-translate-bar"]')!;
        expect(barEl.className).toContain('fr-dark');
        expect(barEl.className).toContain('fr-static');

        // 翻译中同时存在失败项时仍优先展示翻译中（不展示警告点），停止翻译后展示失败数与重试按钮
        progressMocks.emit({active: true, sessionId: 5, running: 1, queued: 0, failed: 2, retryable: 2});
        await settle();
        expect(app.host.textContent).toContain('正在翻译网页');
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

        const alwaysSiteBtn = app.host.querySelector('[data-testid="whole-page-bar-always-site"]')!;
        expect(alwaysSiteBtn.className).toContain('fr-wpb-icon-btn');
        expect(alwaysSiteBtn.textContent?.trim()).toBe('');
        expect(alwaysSiteBtn.getAttribute('aria-label')).toBe('始终翻译此网站');
        expect(alwaysSiteBtn.getAttribute('title')).toBe('始终翻译此网站');
        app.click('[data-testid="whole-page-bar-always-site"]');
        await settle();
        expect(browserSendMessageMock).toHaveBeenCalled();
        expect(configStoreMocks.requestConfigPatch).toHaveBeenCalledWith(
            {alwaysTranslateDomains: ['docs.example.com']},
            expect.any(Function),
        );
        expect(alwaysSiteBtn.getAttribute('aria-label')).toBe('已记住此网站');
        expect(alwaysSiteBtn.getAttribute('title')).toBe('已记住此网站');
        // 再次点击移除域名（成功路径）
        configStoreMocks.config.alwaysTranslateDomains = ['docs.example.com'];
        await app.click('[data-testid="whole-page-bar-always-site"]');
        await settle();
        expect(configStoreMocks.requestConfigPatch).toHaveBeenLastCalledWith(
            {alwaysTranslateDomains: []},
            expect.any(Function),
        );
        expect(alwaysSiteBtn.getAttribute('aria-label')).toBe('始终翻译此网站');
        // 受 *.example.com 通配覆盖时点击星标关闭，仅添加精确主机到 neverAutoTranslateDomains，不删除通配规则
        configStoreMocks.emit({alwaysTranslateDomains: ['*.example.com'], neverAutoTranslateDomains: []});
        await settle();
        expect(alwaysSiteBtn.getAttribute('aria-pressed')).toBe('true');
        await app.click('[data-testid="whole-page-bar-always-site"]');
        await settle();
        expect(configStoreMocks.requestConfigPatch).toHaveBeenLastCalledWith(
            {neverAutoTranslateDomains: ['docs.example.com']},
            expect.any(Function),
        );
        expect(alwaysSiteBtn.getAttribute('aria-pressed')).toBe('false');
        // 再次点击星标恢复，仅移出 neverAutoTranslateDomains
        configStoreMocks.emit({neverAutoTranslateDomains: ['docs.example.com']});
        await settle();
        await app.click('[data-testid="whole-page-bar-always-site"]');
        await settle();
        expect(configStoreMocks.requestConfigPatch).toHaveBeenLastCalledWith(
            {neverAutoTranslateDomains: []},
            expect.any(Function),
        );
        // 失败时回滚
        configStoreMocks.emit({alwaysTranslateDomains: ['docs.example.com'], neverAutoTranslateDomains: []});
        await settle();
        configStoreMocks.requestConfigPatch.mockRejectedValueOnce(new Error('save failed'));
        await app.click('[data-testid="whole-page-bar-always-site"]');
        await settle();
        expect(app.host.querySelector('[data-testid="whole-page-bar-always-site"]')?.getAttribute('aria-pressed')).toBe('true');

        app.click('[data-testid="whole-page-bar-close"]');
        await settle();
        expect(app.host.querySelector('[data-testid="whole-page-translate-bar"]')).toBeNull();
        app.unmount();

        // 缺省域名列表（undefined）在初始挂载与配置更新广播下安全回退为空列表
        configStoreMocks.config.alwaysTranslateDomains = undefined as unknown as string[];
        configStoreMocks.config.neverAutoTranslateDomains = undefined as unknown as string[];
        const fallbackApp = createMountedTestApp(WholePageTranslateBar);
        await settle();
        configStoreMocks.emit({
            alwaysTranslateDomains: undefined as unknown as string[],
            neverAutoTranslateDomains: undefined as unknown as string[],
        });
        await settle();
        fallbackApp.unmount();
        configStoreMocks.config.alwaysTranslateDomains = [];
        configStoreMocks.config.neverAutoTranslateDomains = [];
    });

    it('renders WholePageTranslateBar browser-builtin downloading and blocked prompt states with action buttons in light and dark themes', async () => {
        const winOpenSpy = vi.fn();
        (window as unknown as {open: unknown}).open = winOpenSpy;
        (window as unknown as {matchMedia: unknown}).matchMedia = vi.fn(() => ({
            matches: false,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
        }));

        const WholePageTranslateBar = (await import('@/src/features/full-page-translation/ui/WholePageTranslateBar.vue')).default;
        const app = createMountedTestApp(WholePageTranslateBar);
        await settle();

        // 1. downloading 状态显示进度与 spinner
        let resolveDownload!: (res: {status: 'unsupported-browser' | 'unsupported-language' | 'preparation-failed' | 'ready'}) => void;
        let emitProgress!: (pct: number) => void;
        const makeStatePorts = (
            prepareBrowserBuiltin: WholePageTranslateActionPorts['prepareBrowserBuiltin'],
        ): WholePageTranslateActionPorts => ({
            isFullPageActive: () => false,
            getSessionId: () => undefined,
            startFullPage: () => 1,
            restoreOriginal: vi.fn(),
            switchDisplayMode: () => true,
            getConfig: () => ({
                on: true,
                to: 'zh-Hans',
                wholePageTranslateBarVisibility: 'mode-only',
                wholePageTranslateEngine: 'browser-builtin',
                wholePageTranslateFallback: 'prompt-only',
            }),
            prepareBrowserBuiltin,
        });

        toggleWholePageReplaceTranslation(makeStatePorts((_lang, onProgress) => {
            emitProgress = onProgress!;
            return new Promise((resolve) => { resolveDownload = resolve; });
        }));
        emitProgress(0);
        await settle();
        expect(app.host.querySelector('.fr-wpb-status-text')?.textContent?.trim()).toBe('语言包 0%');
        emitProgress(42);
        await settle();
        const barDownloading = app.host.querySelector('[data-testid="whole-page-translate-bar"]')!;
        expect(barDownloading.getAttribute('data-active-engine')).toBe('browser-builtin');
        expect(barDownloading.getAttribute('data-builtin-status')).toBe('downloading');
        expect(barDownloading.className).toContain('fr-translating');
        expect(app.host.querySelector('.fr-wpb-status-text')?.textContent?.trim()).toBe('语言包 42%');
        expect(app.host.querySelector('[data-testid="whole-page-bar-mode-single"]')).not.toBeNull();

        // 2. unsupported-browser 态：隐藏三态切换，显示「改用默认服务」主按钮与带简短文字的「Google 网页」按钮
        resolveDownload({status: 'unsupported-browser'});
        await settle();
        const barUnsupported = app.host.querySelector('[data-testid="whole-page-translate-bar"]')!;
        expect(barUnsupported.getAttribute('data-builtin-status')).toBe('unsupported-browser');
        expect(barUnsupported.className).toContain('fr-blocked');
        expect(barUnsupported.className).toContain('fr-failed');
        expect(app.host.querySelector('.fr-wpb-status-text')?.textContent?.trim()).toBe('不支持内置翻译');
        expect(app.host.querySelector('[data-testid="whole-page-bar-mode-single"]')).toBeNull();
        expect(app.host.querySelector('[data-testid="whole-page-bar-prepare"]')).toBeNull();
        expect(app.host.querySelector('[data-testid="whole-page-bar-always-site"]')).toBeNull();
        expect(app.host.querySelector('[data-testid="whole-page-bar-use-default"]')?.className).toContain('fr-wpb-primary-action');

        // 阻塞态下 Google 网页翻译按钮展示简短文案而非纯图标模式
        const blockedGoogleWebBtn = app.host.querySelector('[data-testid="whole-page-bar-google-web"]')!;
        expect(blockedGoogleWebBtn.className).not.toContain('fr-wpb-icon-btn');
        expect(blockedGoogleWebBtn.textContent?.trim()).toBe('Google 网页');
        app.click('[data-testid="whole-page-bar-google-web"]');
        expect(winOpenSpy).toHaveBeenCalledTimes(1);

        // 3. unsupported-language 态（同时验证深色主题）
        configStoreMocks.emit({theme: 'dark'});
        toggleWholePageReplaceTranslation(makeStatePorts(async () => ({status: 'unsupported-language'})));
        await settle();
        expect(app.host.querySelector('[data-testid="whole-page-translate-bar"]')?.className).toContain('fr-dark');
        expect(app.host.querySelector('[data-testid="whole-page-translate-bar"]')?.getAttribute('data-builtin-status')).toBe('unsupported-language');
        expect(app.host.querySelector('.fr-wpb-status-text')?.textContent?.trim()).toBe('不支持该语种');

        // 4. preparation-failed 态：展示「准备语言包」主按钮与「改用默认服务」次按钮，并可点击触发准备或回退
        toggleWholePageReplaceTranslation(makeStatePorts(async () => ({status: 'preparation-failed'})));
        await settle();
        expect(app.host.querySelector('[data-testid="whole-page-translate-bar"]')?.getAttribute('data-builtin-status')).toBe('preparation-failed');
        expect(app.host.querySelector('.fr-wpb-status-text')?.textContent?.trim()).toBe('语言包准备失败');
        expect(app.host.querySelector('[data-testid="whole-page-bar-prepare"]')?.className).toContain('fr-wpb-primary-action');
        expect(app.host.querySelector('[data-testid="whole-page-bar-use-default"]')?.className).not.toContain('fr-wpb-primary-action');

        // 点击「准备语言包」触发 retryWholePageBuiltinPreparation（经 actionPorts 调用真实 prepareBrowserBuiltinTranslation）
        app.click('[data-testid="whole-page-bar-prepare"]');
        await settle();
        expect(app.host.querySelector('[data-testid="whole-page-translate-bar"]')?.getAttribute('data-builtin-status')).toBe('unsupported-browser');

        // 点击「改用默认服务」触发 triggerWholePageFallbackToDefaultService -> 启动默认服务整页翻译
        runtimeMocks.autoTranslateEnglishPage.mockClear();
        app.click('[data-testid="whole-page-bar-use-default"]');
        await settle();
        expect(runtimeMocks.autoTranslateEnglishPage).toHaveBeenCalledWith(expect.objectContaining({
            displayMode: 'single',
            profileId: WHOLE_PAGE_TRANSLATE_PROFILE_ID,
        }));
        expect(app.host.querySelector('[data-testid="whole-page-translate-bar"]')?.getAttribute('data-active-engine')).toBe('default-service');

        app.unmount();

        // 在 translate.google.com 代理页上隐藏 Google 网页翻译按钮（防止双层代理）
        Object.defineProperty(window, 'location', {
            value: new URL('https://translate.google.com/translate?sl=auto&tl=zh-CN&u=https%3A%2F%2Fexample.com'),
            configurable: true,
        });
        const proxyApp = createMountedTestApp(WholePageTranslateBar);
        await settle();
        expect(proxyApp.host.querySelector('[data-testid="whole-page-bar-google-web"]')).toBeNull();
        proxyApp.unmount();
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

        // 切换翻译引擎、按需显隐的回退策略行与顶部条显示时机 SegmentedControl，并检查收进 FieldHelp 的浏览器原生说明
        const engineButtons = Array.from(app.host.querySelectorAll('[data-testid="whole-page-engine"] button'));
        const fallbackButtons = Array.from(app.host.querySelectorAll('[data-testid="whole-page-fallback"] button'));
        expect(engineButtons.map((btn) => btn.textContent?.trim())).toEqual(['浏览器内置', '默认服务']);
        expect(fallbackButtons.map((btn) => btn.textContent?.trim())).toEqual(['仅提示', '回退默认']);
        const nativeHint = app.host.querySelector('[data-testid="whole-page-native-hint"]')!;
        expect(nativeHint).not.toBeNull();
        expect(nativeHint.tagName.toLowerCase()).toBe('span');
        expect(nativeHint.getAttribute('data-hint')).toContain('Chrome 138+');
        expect(nativeHint.querySelector('.field-help')?.getAttribute('aria-label')).toContain('Chrome 138+');
        expect(nativeHint.querySelector('.el-tooltip-stub')?.getAttribute('data-placement')).toBe('top');
        expect(app.host.querySelectorAll('.settings-item small').length).toBe(0);

        app.triggerEvent('[data-testid="whole-page-fallback"] button:nth-child(2)', 'onClick');
        await settle();
        expect(cfg.wholePageTranslateFallback).toBe('default-service');

        // 切到默认服务时直接隐藏「不可用时」回退行
        app.triggerEvent('[data-testid="whole-page-engine"] button:nth-child(2)', 'onClick');
        await settle();
        expect(cfg.wholePageTranslateEngine).toBe('default-service');
        expect(app.host.querySelector('[data-testid="whole-page-fallback"]')).toBeNull();

        // 切回浏览器内置时重新显示「不可用时」回退行
        app.triggerEvent('[data-testid="whole-page-engine"] button:nth-child(1)', 'onClick');
        await settle();
        expect(cfg.wholePageTranslateEngine).toBe('browser-builtin');
        expect(app.host.querySelectorAll('[data-testid="whole-page-fallback"] button').length).toBe(2);

        const segButtons = Array.from(app.host.querySelectorAll('[data-testid="whole-page-bar-visibility"] button'));
        expect(segButtons.map((btn) => btn.textContent?.trim())).toEqual(['整页模式', '全部全文', '隐藏']);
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
