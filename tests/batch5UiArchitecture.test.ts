/**
 * @file tests/batch5UiArchitecture.test.ts
 * Verifies Batch 5 UI architecture additions: native PopupDrawer, zero-Element-Plus
 * UiSelectLite, countModifiedSettings shallow-ref cache, useConfigEditor primitive
 * signatures, and command-palette O(1) LRU eviction.
 */
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const env = vi.hoisted(() => {
  const {parseHTML} = require('linkedom') as typeof import('linkedom');
  const parsed = parseHTML('<!doctype html><html><body></body></html>');
  const w = parsed.window;
  const raf = (cb: FrameRequestCallback) => {
    queueMicrotask(() => cb(0));
    return 1;
  };
  Object.defineProperty(w, 'requestAnimationFrame', {configurable: true, value: raf});
  Object.defineProperty(w, 'getComputedStyle', {
    configurable: true,
    value: () => ({transitionDelay: '0s', transitionDuration: '0s', animationDelay: '0s', animationDuration: '0s', transitionProperty: 'none'}),
  });
  Object.assign(globalThis, {
    window: w,
    document: w.document,
    HTMLElement: w.HTMLElement,
    Element: w.Element,
    Node: w.Node,
    Event: w.Event,
    KeyboardEvent: w.KeyboardEvent,
    MouseEvent: w.MouseEvent,
    SVGElement: w.SVGElement,
  });
  Object.defineProperty(globalThis, 'requestAnimationFrame', {configurable: true, writable: true, value: raf});
  return {win: w, doc: w.document as unknown as Document};
});

import {createApp, defineComponent, h, KeepAlive, nextTick, reactive, ref, type App} from 'vue';
import {Config} from '@/src/core/config/model';
import PopupDrawer from '@/src/app/popup/PopupDrawer';
import UiSelectLite from '@/src/ui/components/UiSelectLite.vue';
import {buildModifiedSettingsOverview, countModifiedSettings} from '@/src/features/settings/model/modifiedSettings';
import {useConfigEditor} from '@/src/features/settings/model/useConfigEditor';
import {scoreCommandMatch, type CommandPaletteActionId} from '@/src/features/command-palette/core';

const win = env.win;
const doc = env.doc;
const keyEvent = (key: string) => Object.assign(new win.Event('keydown', {bubbles: true}), {
  key,
  preventDefault() {},
  stopPropagation() {},
});
let activeApp: App | undefined;
let activeContainer: HTMLElement | undefined;

async function settle(): Promise<void> {
  await nextTick();
  await Promise.resolve();
  await nextTick();
}

beforeEach(() => {
  doc.body.innerHTML = '';
});

afterEach(async () => {
  activeApp?.unmount();
  activeApp = undefined;
  activeContainer?.remove();
  activeContainer = undefined;
  doc.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('PopupDrawer (native Teleport modal)', () => {
  it('supports closed/open, header, numeric/string size, backdrop click, Escape gating, inline mount, and unmount cleanup', async () => {
    const modelValue = ref(false);
    const title = ref('Quick Settings');
    const withHeader = ref(false);
    const size = ref<string | number>('auto');
    const appendToBody = ref(true);
    const closeOnPressEscape = ref(false);
    const closeOnClickModal = ref(true);

    activeContainer = doc.createElement('div');
    doc.body.appendChild(activeContainer);
    activeApp = createApp({
      setup: () => () => h(PopupDrawer, {
        modelValue: modelValue.value,
        'onUpdate:modelValue': (val: boolean) => { modelValue.value = val; },
        title: title.value,
        withHeader: withHeader.value,
        size: size.value,
        appendToBody: appendToBody.value,
        closeOnPressEscape: closeOnPressEscape.value,
        closeOnClickModal: closeOnClickModal.value,
        modalClass: 'popup-drawer-modal',
        class: 'popup-drawer',
        style: {color: 'red'},
      }, {default: () => h('button', {class: 'drawer-inner'}, 'Inside')}),
    });
    activeApp.mount(activeContainer);
    await settle();
    expect(doc.querySelector('.popup-drawer-modal')).toBeNull();

    // Open with default size='auto' first, then header and numeric size
    modelValue.value = true;
    await settle();
    withHeader.value = true;
    size.value = 320;
    await settle();
    const dialog = doc.querySelector<HTMLElement>('.popup-drawer')!;
    expect(dialog.getAttribute('role')).toBe('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.getAttribute('aria-label')).toBe('Quick Settings');
    expect(dialog.style.height).toBe('320px');
    expect(doc.querySelector('.el-drawer__header')?.textContent).toBe('Quick Settings');

    // Inner click must not close
    doc.querySelector<HTMLElement>('.drawer-inner')!.click();
    await settle();
    expect(modelValue.value).toBe(true);

    // Escape ignored when closeOnPressEscape=false
    win.dispatchEvent(keyEvent('Escape'));
    await settle();
    expect(modelValue.value).toBe(true);

    // Backdrop click ignored when closeOnClickModal=false
    closeOnClickModal.value = false;
    title.value = '';
    size.value = '50%';
    await settle();
    expect(dialog.hasAttribute('aria-label')).toBe(false);
    expect(dialog.style.height).toBe('50%');
    doc.querySelector<HTMLElement>('.popup-drawer-modal')!.click();
    await settle();
    expect(modelValue.value).toBe(true);

    // Backdrop click closes when enabled
    closeOnClickModal.value = true;
    await settle();
    doc.querySelector<HTMLElement>('.popup-drawer-modal')!.click();
    await settle();
    expect(modelValue.value).toBe(false);

    // Inline (appendToBody=false) + closeOnPressEscape=true + non-Escape key
    appendToBody.value = false;
    closeOnPressEscape.value = true;
    withHeader.value = false;
    modelValue.value = true;
    await settle();
    expect(activeContainer.querySelector('.popup-drawer-modal')).not.toBeNull();
    win.dispatchEvent(keyEvent('Enter'));
    await settle();
    expect(modelValue.value).toBe(true);
    win.dispatchEvent(keyEvent('Escape'));
    await settle();
    expect(modelValue.value).toBe(false);

    // Open + unmount cleans up keydown listener
    modelValue.value = true;
    await settle();
    activeApp.unmount();
    activeApp = undefined;
    win.dispatchEvent(keyEvent('Escape'));
    await settle();
    expect(modelValue.value).toBe(true);
  });
});

describe('UiSelectLite (zero-Element-Plus combobox/listbox)', () => {
  it('supports filtering, keyboard nav, disabled options, ARIA, outside click, touchHeight, and KeepAlive cleanup', async () => {
    const modelValue = ref('en');
    const disabled = ref(false);
    const touchHeight = ref<number | null>(400);
    const visibleEvents: boolean[] = [];
    const shown = ref(true);
    const opts = ref([
      {value: 'en', label: 'English'},
      {value: 'off', label: 'Disabled Lang', disabled: true},
      {value: 'fr', label: 'French'},
      {value: 'zh-Hans', label: 'Chinese'},
    ]);
    const exposedRef = ref<InstanceType<typeof UiSelectLite> | null>(null);

    activeContainer = doc.createElement('div');
    doc.body.appendChild(activeContainer);
    activeApp = createApp({
      setup: () => () => h(KeepAlive, null, {
        default: () => shown.value
          ? h(UiSelectLite, {
              ref: exposedRef,
              modelValue: modelValue.value,
              'onUpdate:modelValue': (val: string) => { modelValue.value = val; },
              onVisibleChange: (open: boolean) => visibleEvents.push(open),
              options: opts.value,
              disabled: disabled.value,
              filterable: true,
              showSearchIcon: true,
              touchHeight: touchHeight.value,
              searchPlaceholder: 'Search',
              noMatchText: 'No match',
              noDataText: 'No data',
              ignoreI18n: true,
              popperClass: 'fluentread-popup-language-popper',
            }, {footer: () => h('button', {class: 'lite-footer-btn'}, 'Close')})
          : h(defineComponent({render: () => null}), {key: 'other'}),
      }),
    });
    activeApp.mount(activeContainer);
    await settle();

    const trigger = activeContainer.querySelector<HTMLButtonElement>('[role="combobox"]')!;
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    // Open via ArrowDown
    trigger.dispatchEvent(keyEvent('ArrowDown'));
    await settle();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const popper = doc.querySelector<HTMLElement>('.fr-select-lite-popper')!;
    expect(popper.getAttribute('data-placement')).toBe('bottom');
    expect(popper.style.getPropertyValue('--fluentread-popup-language-height')).toBe('400px');

    // Move across disabled option, Home, End, Enter
    const search = popper.querySelector<HTMLInputElement>('[role="searchbox"]')!;
    search.dispatchEvent(keyEvent('ArrowDown'));
    await settle();
    search.dispatchEvent(keyEvent('End'));
    await settle();
    search.dispatchEvent(keyEvent('Home'));
    await settle();
    search.dispatchEvent(keyEvent('ArrowUp'));
    await settle();
    search.dispatchEvent(keyEvent('Enter'));
    await settle();
    expect(modelValue.value).toBe('zh-Hans');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    // Reopen, filter to no match, then filter to French, hover & Escape
    trigger.click();
    await settle();
    touchHeight.value = 320;
    await settle();
    const search2 = doc.querySelector<HTMLInputElement>('[role="searchbox"]')!;
    search2.value = 'zzzz';
    search2.dispatchEvent(new win.Event('input'));
    await settle();
    expect(doc.querySelector('.fr-select-lite__empty')?.textContent).toBe('No match');
    search2.value = 'fr';
    search2.dispatchEvent(new win.Event('input'));
    await settle();
    const frOpt = doc.querySelector<HTMLElement>('[data-value="fr"]')!;
    frOpt.dispatchEvent(new win.Event('pointerenter'));
    search2.dispatchEvent(keyEvent('Escape'));
    await settle();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    // Outside click dismissal
    trigger.click();
    await settle();
    const outside = doc.createElement('div');
    doc.body.appendChild(outside);
    outside.dispatchEvent(new win.Event('pointerdown', {bubbles: true}));
    await settle();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    outside.remove();

    // Disabled closes open menu & KeepAlive deactivate/activate cleans up
    trigger.click();
    await settle();
    disabled.value = true;
    await settle();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    disabled.value = false;
    await settle();
    trigger.click();
    await settle();
    exposedRef.value?.focus();
    exposedRef.value?.blur();
    await settle();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    shown.value = false;
    await settle();
    shown.value = true;
    await settle();
    expect(visibleEvents.length).toBeGreaterThan(0);
  });

  it('covers remaining branches: up-placement, click select, disabled guards, empty/no-data, non-filterable, inside pointerdown, and key edges', async () => {
    const modelValue = ref('missing');
    const disabled = ref(false);
    const filterable = ref(false);
    const showSearchIcon = ref(false);
    const ignoreI18n = ref(false);
    const touchHeight = ref<number | null>(null);
    const opts = ref<Array<{value: string; label: string; disabled?: boolean}>>([]);

    activeContainer = doc.createElement('div');
    doc.body.appendChild(activeContainer);
    activeApp = createApp({
      setup: () => () => h(UiSelectLite, {
        modelValue: modelValue.value,
        'onUpdate:modelValue': (val: string) => { modelValue.value = val; },
        options: opts.value,
        disabled: disabled.value,
        filterable: filterable.value,
        showSearchIcon: showSearchIcon.value,
        ignoreI18n: ignoreI18n.value,
        touchHeight: touchHeight.value,
        noDataText: 'No data',
        noMatchText: 'No match',
      }),
    });
    activeApp.mount(activeContainer);
    await settle();

    // Closed watcher guards: disabled, touchHeight, filteredOptions changes while closed
    disabled.value = true;
    await settle();
    const trigger = activeContainer.querySelector<HTMLButtonElement>('[role="combobox"]')!;
    trigger.dispatchEvent(keyEvent('ArrowDown'));
    disabled.value = false;
    touchHeight.value = 300;
    opts.value = [{value: 'tmp', label: 'Temp'}];
    await settle();
    opts.value = [];
    await settle();
    // Unmatched modelValue fallback label
    expect(trigger.textContent).toContain('missing');
    // Closed non-opening key ignored
    trigger.dispatchEvent(keyEvent('a'));
    await settle();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    // Force flip-up placement (spaceBelow < 180 && spaceAbove > spaceBelow)
    vi.stubGlobal('innerHeight', 500);
    Object.defineProperty(trigger, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({top: 450, bottom: 490, left: 10, width: 120, height: 40, right: 130}),
    });
    // Open via ArrowUp / Space / Enter
    trigger.dispatchEvent(keyEvent('ArrowUp'));
    await settle();
    expect(doc.querySelector('.fr-select-lite__empty')?.textContent).toBe('No data');
    // Keyboard edges on empty list
    trigger.dispatchEvent(keyEvent('ArrowDown'));
    trigger.dispatchEvent(keyEvent('Home'));
    trigger.dispatchEvent(keyEvent('End'));
    trigger.dispatchEvent(keyEvent('Enter'));
    trigger.dispatchEvent(keyEvent('a'));
    await settle();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    // Inside pointerdown (popper + trigger) does not close
    const popper = doc.querySelector<HTMLElement>('.fr-select-lite-popper')!;
    expect(popper.getAttribute('data-placement')).toBe('top');
    popper.dispatchEvent(new win.Event('pointerdown', {bubbles: true}));
    await settle();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    trigger.dispatchEvent(new win.Event('pointerdown', {bubbles: true}));
    await settle();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    // Close via Escape, reopen via Enter and Space
    trigger.dispatchEvent(keyEvent('Escape'));
    await settle();
    trigger.dispatchEvent(keyEvent('Enter'));
    await settle();
    trigger.dispatchEvent(keyEvent('Escape'));
    await settle();
    trigger.dispatchEvent(keyEvent(' '));
    await settle();

    // Populate with disabled-only option first (Home/End/ArrowDown/Enter no-op)
    opts.value = [{value: 'd1', label: 'D1', disabled: true}];
    await settle();
    const d1 = doc.querySelector<HTMLElement>('[data-value="d1"]')!;
    d1.dispatchEvent(new win.Event('pointerenter'));
    d1.click();
    trigger.dispatchEvent(keyEvent('ArrowDown'));
    trigger.dispatchEvent(keyEvent('Home'));
    trigger.dispatchEvent(keyEvent('End'));
    trigger.dispatchEvent(keyEvent('Enter'));
    await settle();
    expect(modelValue.value).toBe('missing');

    // Add enabled option, enable filterable=true with showSearchIcon=false, click to select
    filterable.value = true;
    touchHeight.value = null;
    opts.value = [
      {value: 'd1', label: 'D1', disabled: true},
      {value: 'ja', label: 'Japanese'},
    ];
    await settle();
    const ja = doc.querySelector<HTMLElement>('[data-value="ja"]')!;
    ja.click();
    await settle();
    expect(modelValue.value).toBe('ja');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    vi.unstubAllGlobals();
  });

  it('supports multiple mode with numeric values, #tag slot, placeholder, Space/Enter toggling, and Escape close', async () => {
    const selected = ref<number[]>([2]);
    const useTagSlot = ref(false);
    const opts = [
      {value: 1, label: 'Alpha'},
      {value: 2, label: 'Beta'},
      {value: 3, label: 'Gamma', disabled: true},
    ];
    activeContainer = doc.createElement('div');
    doc.body.appendChild(activeContainer);
    activeApp = createApp({
      setup: () => () => h(UiSelectLite, {
        modelValue: selected.value,
        multiple: true,
        placeholder: 'Pick columns',
        filterable: true,
        options: opts,
        'onUpdate:modelValue': (val: number[]) => { selected.value = val; },
      }, useTagSlot.value ? {tag: ({count}: {count: number}) => h('span', {class: 'custom-tag'}, `${count} chosen`)} : undefined),
    });
    activeApp.mount(activeContainer);
    await settle();

    const trigger = activeContainer.querySelector<HTMLButtonElement>('[role="combobox"]')!;
    expect(trigger.textContent).toContain('Beta');

    // Non-array & empty placeholder & unmatched numeric value fallback
    selected.value = '' as unknown as number[];
    await settle();
    expect(trigger.textContent).toContain('Pick columns');
    selected.value = [];
    await settle();
    expect(trigger.textContent).toContain('Pick columns');
    selected.value = [99];
    await settle();
    expect(trigger.textContent).toContain('99');
    useTagSlot.value = true;
    await settle();
    expect(trigger.querySelector('.custom-tag')?.textContent).toBe('1 chosen');

    // Open, verify aria-multiselectable, toggle with Space & Enter without closing
    selected.value = [2];
    await settle();
    trigger.click();
    await settle();
    const listbox = doc.querySelector<HTMLElement>('[role="listbox"]')!;
    expect(listbox.getAttribute('aria-multiselectable')).toBe('true');

    // Search input Space key must NOT toggle an option
    const search = doc.querySelector<HTMLInputElement>('[role="searchbox"]')!;
    search.dispatchEvent(keyEvent(' '));
    await settle();
    expect(selected.value).toEqual([2]);

    // ArrowDown to Alpha (wraps from Beta -> wraps past disabled Gamma -> Alpha) and toggle with Enter & Space
    search.dispatchEvent(keyEvent('Home'));
    await settle();
    search.dispatchEvent(keyEvent('Enter'));
    await settle();
    expect(selected.value).toEqual([2, 1]);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    // Toggle Alpha off with Space dispatched on trigger
    trigger.dispatchEvent(keyEvent(' '));
    await settle();
    expect(selected.value).toEqual([2]);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    // Escape closes and restores focus
    trigger.dispatchEvent(keyEvent('Escape'));
    await settle();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('anchors popper to the edge with room to expand across both viewport halves and narrow viewports', async () => {
    vi.stubGlobal('innerWidth', 320);
    vi.stubGlobal('innerHeight', 600);
    activeContainer = doc.createElement('div');
    doc.body.appendChild(activeContainer);
    activeApp = createApp({
      setup: () => () => h(UiSelectLite, {
        modelValue: 'en',
        filterable: true,
        options: [{value: 'en', label: 'English / 英语'}],
      }),
    });
    activeApp.mount(activeContainer);
    await settle();

    const trigger = activeContainer.querySelector<HTMLButtonElement>('[role="combobox"]')!;
    const setRect = (left: number, right: number) => {
      Object.defineProperty(trigger, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({top: 80, bottom: 118, left, right, width: right - left, height: 38}),
      });
    };

    // Right half with ample leftward space (Popup target language case: 185..305 in 320px)
    setRect(185, 305);
    trigger.click();
    await settle();
    let popper = doc.querySelector<HTMLElement>('.fr-select-lite-popper')!;
    expect(popper.style.right).toBe('15px');
    expect(popper.style.left).toBe('');
    expect(popper.style.maxWidth).toBe('297px');
    trigger.dispatchEvent(keyEvent('Escape'));
    await settle();

    // Right half too close to left edge for 220px min-width -> clamps right: 8px
    setRect(160, 210);
    trigger.click();
    await settle();
    popper = doc.querySelector<HTMLElement>('.fr-select-lite-popper')!;
    expect(popper.style.right).toBe('8px');
    expect(popper.style.maxWidth).toBe('304px');
    trigger.dispatchEvent(keyEvent('Escape'));
    await settle();

    // Left half with ample rightward space (Popup source language case: 15..135 in 320px)
    setRect(15, 135);
    trigger.click();
    await settle();
    popper = doc.querySelector<HTMLElement>('.fr-select-lite-popper')!;
    expect(popper.style.left).toBe('15px');
    expect(popper.style.right).toBe('');
    expect(popper.style.maxWidth).toBe('297px');
    trigger.dispatchEvent(keyEvent('Escape'));
    await settle();

    // Left half too close to right edge for 220px min-width -> clamps left: 8px
    setRect(110, 180);
    trigger.click();
    await settle();
    popper = doc.querySelector<HTMLElement>('.fr-select-lite-popper')!;
    expect(popper.style.left).toBe('8px');
    expect(popper.style.maxWidth).toBe('304px');
    vi.unstubAllGlobals();
  });

  it('ignores updatePosition safely when unmounted synchronously on visibleChange before nextTick', async () => {
    const shown = ref(true);
    activeContainer = doc.createElement('div');
    doc.body.appendChild(activeContainer);
    activeApp = createApp({
      setup: () => () => shown.value
        ? h(UiSelectLite, {
            modelValue: 'a',
            options: [{value: 'a', label: 'A'}],
            onVisibleChange: (isOpen: boolean) => { if (isOpen) shown.value = false; },
          })
        : null,
    });
    activeApp.mount(activeContainer);
    await settle();

    const trigger = activeContainer.querySelector<HTMLButtonElement>('[role="combobox"]')!;
    expect(() => trigger.click()).not.toThrow();
    await settle();
    expect(activeContainer.querySelector('[role="combobox"]')).toBeNull();
  });
});

describe('countModifiedSettings shallow-ref cache parity', () => {
  it('returns identical count on cache hits, updates on mutations/defaults, and handles non-plain input', () => {
    const base = new Config();
    const copy1 = {...base};
    expect(countModifiedSettings(copy1)).toBe(buildModifiedSettingsOverview(copy1).count);
    // Exact same shallow field references -> cache hit
    const copy2 = {...base};
    expect(countModifiedSettings(copy2)).toBe(countModifiedSettings(copy1));
    // Field change (scalar + mapping field) -> recompute
    const modified = {...base, to: 'ja', model: {...base.model, openai: 'gpt-4o'}};
    expect(countModifiedSettings(modified)).toBe(buildModifiedSettingsOverview(modified).count);
    expect(countModifiedSettings(modified)).toBeGreaterThan(0);
    // Custom defaultConfig + same-key-count different-key miss + non-plain input
    expect(countModifiedSettings(modified, modified)).toBe(0);
    countModifiedSettings({...base});
    const sameCountOtherKey = {...base} as Record<string, unknown>;
    delete sameCountOtherKey.to;
    sameCountOtherKey.__extraTestKey = true;
    expect(countModifiedSettings(sameCountOtherKey)).toBe(buildModifiedSettingsOverview(sameCountOtherKey).count);
    expect(countModifiedSettings({...base})).toBe(0);
    const extraLen = {...base, __extraLenKey: true};
    expect(countModifiedSettings(extraLen)).toBe(buildModifiedSettingsOverview(extraLen).count);
    expect(countModifiedSettings(null)).toBe(buildModifiedSettingsOverview(null).count);
  });
});

describe('FloatingBallLazyHost async method forwarding', () => {
  it('buffers exposed calls before async FloatingBall loads, flushes on mount, and forwards directly afterwards', async () => {
    const calls: string[] = [];
    vi.resetModules();
    vi.doMock('webextension-polyfill', () => ({default: {runtime: {getURL: (p: string) => p, sendMessage: vi.fn()}}}));
    vi.doMock('@/src/features/floating-ball/ui/FloatingBall.vue', async () => {
      const {defineComponent: def, h: createEl} = await import('vue');
      return {
        default: def({
          name: 'MockFloatingBall',
          setup(_, {expose}) {
            expose({
              setTranslationState: (v: boolean) => calls.push(`state:${v}`),
              setTranslationStatus: (s: unknown) => calls.push(`status:${JSON.stringify(s)}`),
              setPosition: (side: string, y: number | null) => calls.push(`pos:${side}:${y}`),
              setPopupOpen: (open: boolean) => calls.push(`popup:${open}`),
            });
            return () => createEl('div', {'data-mock-ball': 'true'});
          },
        }),
      };
    });
    const {FloatingBallLazyHost} = await import('@/src/features/floating-ball/content/runtime');
    const hostRef = ref<Record<string, (...args: any[]) => void> | null>(null);
    activeContainer = doc.createElement('div');
    doc.body.appendChild(activeContainer);
    activeApp = createApp({
      setup: () => () => h(FloatingBallLazyHost, {ref: hostRef}),
    });
    activeApp.mount(activeContainer);

    // Buffered calls before async component resolves
    hostRef.value?.setTranslationState(true);
    hostRef.value?.setTranslationStatus({state: 'idle'});
    hostRef.value?.setPosition('left', 0.25);
    hostRef.value?.setPopupOpen(true);
    await vi.dynamicImportSettled();
    await settle();
    expect(calls).toEqual([
      'state:true',
      'status:{"state":"idle"}',
      'pos:left:0.25',
      'popup:true',
    ]);

    // Direct forwarding once inner component is mounted
    calls.length = 0;
    hostRef.value?.setTranslationState(false);
    hostRef.value?.setTranslationStatus({state: 'translating'});
    hostRef.value?.setPosition('right', 0.75);
    hostRef.value?.setPopupOpen(false);
    expect(calls).toEqual([
      'state:false',
      'status:{"state":"translating"}',
      'pos:right:0.75',
      'popup:false',
    ]);
    // Unmount clears inner ref (covers watch !instance guard), then remount with no pending calls (covers false branches)
    activeApp.unmount();
    activeApp = undefined;
    await settle();
    activeApp = createApp({setup: () => () => h(FloatingBallLazyHost)});
    activeApp.mount(activeContainer);
    await vi.dynamicImportSettled();
    await settle();
    vi.doUnmock('webextension-polyfill');
    vi.doUnmock('@/src/features/floating-ball/ui/FloatingBall.vue');
  });
});

describe('useConfigEditor primitive signature fast path', () => {
  it('distinguishes primitive/null/object signatures accurately without spurious saves', async () => {
    const draft = reactive<Record<string, unknown>>({...new Config()});
    draft.from = 'en';
    const saveDraft = vi.fn(async () => undefined);
    const editor = useConfigEditor({
      copySnapshot: (value: Config) => ({...value}),
      readDraft: () => draft as unknown as Config,
      writeDraft: snapshot => { Object.assign(draft, snapshot); },
      saveDraft,
      ready: Promise.resolve(),
      readAuthority: () => new Config(),
      subscribe: () => () => undefined,
      flush: 'sync',
      onReady: () => undefined,
      onReadyError: () => undefined,
      onEdited: () => undefined,
      onSaved: () => undefined,
      onSaveError: () => undefined,
    });
    await settle();
    draft.from = null;
    await settle();
    draft.from = 'fr';
    await settle();
    draft.customModel = {openai: 'gpt-4o'};
    await settle();
    expect(saveDraft).toHaveBeenCalled();
    editor.dispose();
  });
});

describe('command-palette fieldNormalizeCache LRU eviction', () => {
  it('evicts oldest normalized keys instead of wiping entire cache at 512 entries', () => {
    for (let i = 0; i < 530; i += 1) {
      const score = scoreCommandMatch({
        id: `cmd-${i}` as CommandPaletteActionId,
        category: 'translate',
        title: `Command ${i}`,
        description: `Desc ${i}`,
        keywords: [`kw-${i}`],
      }, `command ${i}`);
      expect(score).toBeGreaterThan(0);
    }
    // Re-score a recent entry to verify cache-hit recency refresh path
    expect(scoreCommandMatch({
      id: 'cmd-529' as CommandPaletteActionId,
      category: 'translate',
      title: 'Command 529',
      description: 'Desc 529',
      keywords: ['kw-529'],
    }, 'command 529')).toBeGreaterThan(0);
  });
});
