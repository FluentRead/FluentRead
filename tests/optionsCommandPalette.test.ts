import { parseHTML } from 'linkedom';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  OPTIONS_PALETTE_GROUP_ORDER,
  OPTIONS_PALETTE_RECENT_KEY,
  buildOptionsPaletteGroups,
  highlightPaletteSegments,
  pushRecentPaletteId,
  readRecentPaletteIds,
  recordRecentPaletteId,
  shouldIgnorePaletteShortcut,
  writeRecentPaletteIds,
  type OptionsPaletteItem,
  type PaletteStorageLike,
} from '@/src/features/settings/model/optionsCommandPalette';

const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
let domWindow: ReturnType<typeof parseHTML>['window'];
let vueMod: typeof import('vue');
let OptionsCommandPalette: typeof import('@/src/features/settings/ui/components/OptionsCommandPalette.vue').default;

beforeAll(async () => {
  const parsed = parseHTML('<!doctype html><html><body></body></html>');
  domWindow = parsed.window;
  for (const [k, v] of Object.entries({
    window: domWindow,
    document: domWindow.document,
    Element: domWindow.Element,
    HTMLElement: domWindow.HTMLElement,
    SVGElement: domWindow.SVGElement,
    Node: domWindow.Node,
    Event: domWindow.Event,
    Document: domWindow.Document,
    ShadowRoot: domWindow.ShadowRoot,
  })) {
    savedGlobals.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  }
  vueMod = await import('vue');
  OptionsCommandPalette = (await import('@/src/features/settings/ui/components/OptionsCommandPalette.vue')).default;
});

afterAll(() => {
  for (const [key, desc] of savedGlobals) {
    if (desc) Object.defineProperty(globalThis, key, desc);
    else Reflect.deleteProperty(globalThis, key);
  }
  savedGlobals.clear();
});

function createMemoryStorage(initial: Record<string, string> = {}): PaletteStorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    store,
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
  };
}

function dispatchKey(el: Element, key: string, init: Record<string, unknown> = {}) {
  const event = new domWindow.Event('keydown', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'key', { value: key, configurable: true });
  for (const [k, v] of Object.entries(init)) {
    Object.defineProperty(event, k, { value: v, configurable: true });
  }
  el.dispatchEvent(event);
  return event;
}

const sampleItems: OptionsPaletteItem[] = [
  {
    id: 'action:toggle-theme',
    group: 'quick-actions',
    actionId: 'toggle-theme',
    label: 'Toggle dark / light theme',
    description: 'Switch appearance immediately',
    keywords: 'theme dark light',
    shortcut: '⌘T',
  },
  {
    id: 'action:modified-settings',
    group: 'quick-actions',
    actionId: 'modified-settings',
    label: 'View modified settings',
    badge: '3',
  },
  {
    id: 'section:settings-general',
    group: 'settings',
    sectionId: 'settings-general',
    label: 'General settings',
    description: 'App language and defaults',
    keywords: 'language mode',
  },
  {
    id: 'section:settings-services',
    group: 'settings',
    sectionId: 'settings-services',
    label: 'Translation services',
    description: 'API key and OpenAI providers',
    keywords: 'openai deepseek',
  },
];

describe('src/features/settings/model/optionsCommandPalette.ts', () => {
  it('manages bounded deduplicated recent IDs safely', () => {
    expect(OPTIONS_PALETTE_GROUP_ORDER).toEqual(['recent', 'quick-actions', 'settings']);
    expect(pushRecentPaletteId(['a', 'b', 'c'], 'b', 3)).toEqual(['b', 'a', 'c']);
    expect(pushRecentPaletteId(['a', 'b', 'c'], 'd', 3)).toEqual(['d', 'a', 'b']);
    expect(pushRecentPaletteId(['a', ' ', 'b'], '  ', 3)).toEqual(['a', 'b']);
    expect(pushRecentPaletteId(['a'], 'b', 0)).toEqual([]);

    const storage = createMemoryStorage();
    expect(readRecentPaletteIds(storage)).toEqual([]);
    expect(recordRecentPaletteId('section:settings-general', storage, 2)).toEqual(['section:settings-general']);
    expect(recordRecentPaletteId('action:toggle-theme', storage, 2)).toEqual([
      'action:toggle-theme',
      'section:settings-general',
    ]);
    expect(recordRecentPaletteId('section:settings-services', storage, 2)).toEqual([
      'section:settings-services',
      'action:toggle-theme',
    ]);
    expect(JSON.parse(storage.store.get(OPTIONS_PALETTE_RECENT_KEY)!)).toEqual([
      'section:settings-services',
      'action:toggle-theme',
    ]);

    // Invalid / non-array / throwing storage fallbacks
    expect(readRecentPaletteIds(createMemoryStorage({ [OPTIONS_PALETTE_RECENT_KEY]: 'not-json' }))).toEqual([]);
    expect(readRecentPaletteIds(createMemoryStorage({ [OPTIONS_PALETTE_RECENT_KEY]: '{"a":1}' }))).toEqual([]);
    expect(
      readRecentPaletteIds(createMemoryStorage({ [OPTIONS_PALETTE_RECENT_KEY]: JSON.stringify([42, 'ok', 'ok', '']) })),
    ).toEqual(['ok']);
    expect(
      readRecentPaletteIds({
        getItem: () => {
          throw new Error('blocked');
        },
      }),
    ).toEqual([]);
    expect(() =>
      writeRecentPaletteIds(['a'], {
        setItem: () => {
          throw new Error('quota');
        },
      }),
    ).not.toThrow();

    // Default global localStorage fallback (when present) and missing fallback (when undefined)
    const memGlobal = createMemoryStorage();
    const savedLs = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: memGlobal });
    try {
      writeRecentPaletteIds(['g1']);
      expect(readRecentPaletteIds()).toEqual(['g1']);
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: undefined });
      expect(readRecentPaletteIds()).toEqual([]);
      expect(() => writeRecentPaletteIds(['a'])).not.toThrow();
    } finally {
      if (savedLs) Object.defineProperty(globalThis, 'localStorage', savedLs);
      else Reflect.deleteProperty(globalThis, 'localStorage');
    }
  });

  it('groups items in recent -> quick-actions -> settings order and scores queries', () => {
    const withDuplicate: OptionsPaletteItem[] = [
      ...sampleItems,
      { id: 'section:settings-general', group: 'settings', label: 'Duplicate ignored' },
      { id: 'recent:direct', group: 'recent', label: 'Direct recent item' },
    ];

    const emptyQueryGroups = buildOptionsPaletteGroups(withDuplicate, '', ['section:settings-services', 'missing']);
    expect(emptyQueryGroups.map((g) => g.id)).toEqual(['recent', 'quick-actions', 'settings']);
    expect(emptyQueryGroups[0].items.map((i) => i.id)).toEqual(['section:settings-services']);
    expect(emptyQueryGroups[1].items.map((i) => i.id)).toEqual(['action:toggle-theme', 'action:modified-settings']);

    // Without recent IDs, recent group is omitted
    const noRecent = buildOptionsPaletteGroups(sampleItems, '   ');
    expect(noRecent.map((g) => g.id)).toEqual(['quick-actions', 'settings']);

    // Active query scores across label/keywords/description and keeps deterministic tie order
    const searchGroups = buildOptionsPaletteGroups(
      [
        ...sampleItems,
        { id: 'section:settings-b', group: 'settings', label: 'OpenAI backup', description: '' },
        { id: 'section:settings-c', group: 'settings', label: 'OpenAI cache', description: '' },
      ],
      'openai',
    );
    expect(searchGroups.map((g) => g.id)).toEqual(['settings']);
    expect(searchGroups[0].items.map((i) => i.id)).toEqual([
      'section:settings-b',
      'section:settings-c',
      'section:settings-services',
    ]);

    // Item with explicit description match only and non-match
    expect(buildOptionsPaletteGroups(sampleItems, 'immediately').map((g) => g.id)).toEqual(['quick-actions']);
    expect(buildOptionsPaletteGroups(sampleItems, 'zzzz-no-match')).toEqual([]);
  });

  it('highlights query segments safely including overlapping ranges and special chars', () => {
    expect(highlightPaletteSegments('', 'abc')).toEqual([]);
    expect(highlightPaletteSegments('OpenAI API', '')).toEqual([{ text: 'OpenAI API', matched: false }]);
    expect(highlightPaletteSegments('OpenAI API', '   ')).toEqual([{ text: 'OpenAI API', matched: false }]);
    expect(highlightPaletteSegments('OpenAI API', 'nope')).toEqual([{ text: 'OpenAI API', matched: false }]);
    expect(highlightPaletteSegments('OpenAI API', 'openai')).toEqual([
      { text: 'OpenAI', matched: true },
      { text: ' API', matched: false },
    ]);
    // Overlapping / adjacent range merging including same-start tie-breaker
    expect(highlightPaletteSegments('abcdef', 'ab abc bcd')).toEqual([
      { text: 'abcd', matched: true },
      { text: 'ef', matched: false },
    ]);
    // Special regex characters treated literally (tokenized on whitespace)
    expect(highlightPaletteSegments('a+b (c)?', 'a+b (c)?')).toEqual([
      { text: 'a+b', matched: true },
      { text: ' ', matched: false },
      { text: '(c)?', matched: true },
    ]);
    // Multiple non-overlapping matches including trailing remainder
    expect(highlightPaletteSegments('one two one!', 'one')).toEqual([
      { text: 'one', matched: true },
      { text: ' two ', matched: false },
      { text: 'one', matched: true },
      { text: '!', matched: false },
    ]);
  });

  it('filters global Meta+K / Ctrl+K shortcuts safely', () => {
    const makeEv = (overrides: Partial<KeyboardEvent> & { target?: EventTarget | null } = {}) =>
      ({
        isComposing: false,
        key: 'k',
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        target: null,
        ...overrides,
      }) as unknown as KeyboardEvent;

    expect(shouldIgnorePaletteShortcut(makeEv())).toBe(false);
    expect(shouldIgnorePaletteShortcut(makeEv({ metaKey: false, ctrlKey: true, key: 'K' }))).toBe(false);
    expect(shouldIgnorePaletteShortcut(makeEv({ isComposing: true }))).toBe(true);
    expect(shouldIgnorePaletteShortcut(makeEv({ key: 'p' }))).toBe(true);
    expect(shouldIgnorePaletteShortcut(makeEv({ metaKey: false, ctrlKey: false }))).toBe(true);
    expect(shouldIgnorePaletteShortcut(makeEv({ altKey: true }))).toBe(true);
    expect(shouldIgnorePaletteShortcut(makeEv({ shiftKey: true }))).toBe(true);

    const recorderEl = document.createElement('div');
    recorderEl.setAttribute('data-hotkey-recording', 'true');
    const inner = document.createElement('input');
    recorderEl.appendChild(inner);
    expect(shouldIgnorePaletteShortcut(makeEv({ target: inner }))).toBe(true);

    const normalEl = document.createElement('input');
    expect(shouldIgnorePaletteShortcut(makeEv({ target: normalEl }))).toBe(false);
  });
});

describe('src/features/settings/ui/components/OptionsCommandPalette.vue', () => {
  function mountPalette(initialOpen = false, items: OptionsPaletteItem[] = sampleItems, recentIds: string[] = ['section:settings-services']) {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const modelValue = vueMod.ref(initialOpen);
    const itemList = vueMod.ref(items);
    const recents = vueMod.ref(recentIds);
    const selected: OptionsPaletteItem[] = [];

    const app = vueMod.createApp({
      render: () =>
        vueMod.h(OptionsCommandPalette, {
          modelValue: modelValue.value,
          items: itemList.value,
          recentIds: recents.value,
          'onUpdate:modelValue': (open: boolean) => {
            modelValue.value = open;
          },
          onSelect: (item: OptionsPaletteItem) => {
            selected.push(item);
          },
        }),
    });
    app.mount(host);

    return {
      host,
      modelValue,
      itemList,
      recents,
      selected,
      unmount: () => {
        app.unmount();
        host.remove();
      },
    };
  }

  it('supports grouped display, search highlight, keyboard navigation, selection, and close flows', async () => {
    const { nextTick } = vueMod;
    const mounted = mountPalette(false);
    try {
      expect(mounted.host.querySelector('[data-testid="options-command-palette"]')).toBeNull();

      mounted.modelValue.value = true;
      await nextTick();
      await nextTick();

      const dialog = mounted.host.querySelector('[data-testid="options-command-palette"]')!;
      const input = mounted.host.querySelector('[data-testid="options-command-palette-input"]') as HTMLInputElement;
      const backdrop = mounted.host.querySelector('[data-testid="options-command-palette-backdrop"]')!;
      const closeBtn = mounted.host.querySelector('[data-testid="options-command-palette-close"]')!;
      expect(dialog.getAttribute('role')).toBe('dialog');
      expect(input.getAttribute('role')).toBe('combobox');

      const options = mounted.host.querySelectorAll('[role="option"]');
      // 1 recent + 2 quick-actions + 2 settings = 5
      expect(options.length).toBe(5);
      expect(options[0].getAttribute('aria-selected')).toBe('true');

      const scrollSpy = vi.fn();
      for (const opt of options) {
        (opt as HTMLElement).scrollIntoView = scrollSpy;
      }

      // Keyboard navigation: ArrowUp wraps to last, Home jumps to 0, End jumps to last, ArrowDown wraps to 0
      dispatchKey(input, 'ArrowUp');
      await nextTick();
      expect(options[4].getAttribute('aria-selected')).toBe('true');
      dispatchKey(input, 'Home');
      await nextTick();
      expect(options[0].getAttribute('aria-selected')).toBe('true');
      dispatchKey(input, 'End');
      await nextTick();
      expect(options[4].getAttribute('aria-selected')).toBe('true');
      dispatchKey(input, 'ArrowDown');
      await nextTick();
      expect(options[0].getAttribute('aria-selected')).toBe('true');

      // IME composition keydown is ignored
      dispatchKey(input, 'ArrowDown', { isComposing: true });
      await nextTick();
      expect(options[0].getAttribute('aria-selected')).toBe('true');

      // Mouse hover switches active option
      options[2].dispatchEvent(new domWindow.Event('mouseenter'));
      await nextTick();
      expect(options[2].getAttribute('aria-selected')).toBe('true');

      // Unhandled key falls through cleanly
      dispatchKey(input, 'a');
      await nextTick();

      // Search filters and renders <mark> highlights in both label and description
      input.value = 'translation';
      input.dispatchEvent(new domWindow.Event('input', { bubbles: true }));
      await nextTick();
      const labelFiltered = mounted.host.querySelectorAll('[role="option"]');
      expect(labelFiltered[0].querySelector('.fr-options-palette-option-label mark')?.textContent).toBe('Translation');

      input.value = 'openai';
      input.dispatchEvent(new domWindow.Event('input', { bubbles: true }));
      await nextTick();
      const filteredOptions = mounted.host.querySelectorAll('[role="option"]');
      expect(filteredOptions.length).toBe(1);
      expect(filteredOptions[0].querySelector('mark')?.textContent).toBe('OpenAI');

      // Enter selects active filtered option and closes; also cover scrollActiveIntoView guard when listbox unmounts before tick
      dispatchKey(input, 'ArrowDown');
      dispatchKey(input, 'Enter');
      await nextTick();
      expect(mounted.selected).toHaveLength(1);
      expect(mounted.selected[0].id).toBe('section:settings-services');
      expect(mounted.modelValue.value).toBe(false);

      // Cover scrollActiveIntoView guard when closed right after ArrowDown (before nextTick)
      mounted.modelValue.value = true;
      await nextTick();
      await nextTick();
      const inputGuard = mounted.host.querySelector('[data-testid="options-command-palette-input"]') as HTMLInputElement;
      dispatchKey(inputGuard, 'ArrowDown');
      mounted.modelValue.value = false;
      await nextTick();

      // Reopen resets query and activeIndex
      mounted.modelValue.value = true;
      await nextTick();
      await nextTick();
      const reopenedInput = mounted.host.querySelector('[data-testid="options-command-palette-input"]') as HTMLInputElement;
      expect(reopenedInput.value).toBe('');

      // Empty query results render status empty state and ignore navigation keys
      reopenedInput.value = 'zzzz-not-found';
      reopenedInput.dispatchEvent(new domWindow.Event('input', { bubbles: true }));
      await nextTick();
      expect(mounted.host.querySelector('[data-testid="options-command-palette-empty"]')?.textContent).toBeTruthy();
      dispatchKey(reopenedInput, 'ArrowDown');
      dispatchKey(reopenedInput, 'ArrowUp');
      dispatchKey(reopenedInput, 'Home');
      dispatchKey(reopenedInput, 'End');
      dispatchKey(reopenedInput, 'Enter');
      await nextTick();
      expect(mounted.modelValue.value).toBe(true);

      // Close button closes palette
      mounted.host.querySelector('[data-testid="options-command-palette-close"]')!.dispatchEvent(new domWindow.Event('click'));
      await nextTick();
      expect(mounted.modelValue.value).toBe(false);

      // Reopen and shrink items to trigger activeIndex clamping, then click option directly
      mounted.modelValue.value = true;
      await nextTick();
      await nextTick();
      const input2 = mounted.host.querySelector('[data-testid="options-command-palette-input"]') as HTMLInputElement;
      dispatchKey(input2, 'End');
      await nextTick();
      mounted.itemList.value = [sampleItems[0]];
      await nextTick();
      const singleOpt = mounted.host.querySelector('[role="option"]')!;
      expect(singleOpt.getAttribute('aria-selected')).toBe('true');
      singleOpt.dispatchEvent(new domWindow.Event('click'));
      await nextTick();
      expect(mounted.selected[1].id).toBe('action:toggle-theme');
      expect(mounted.modelValue.value).toBe(false);

      // Reopen and test Escape + backdrop click close
      mounted.modelValue.value = true;
      await nextTick();
      await nextTick();
      const dialog2 = mounted.host.querySelector('[data-testid="options-command-palette"]')!;
      dispatchKey(dialog2, 'Escape');
      await nextTick();
      expect(mounted.modelValue.value).toBe(false);

      mounted.modelValue.value = true;
      await nextTick();
      await nextTick();
      const backdrop2 = mounted.host.querySelector('[data-testid="options-command-palette-backdrop"]')!;
      backdrop2.dispatchEvent(new domWindow.Event('click'));
      await nextTick();
      expect(mounted.modelValue.value).toBe(false);

      // Silence unused variable references from earlier assertions
      expect(backdrop).toBeTruthy();
      expect(closeBtn).toBeTruthy();
    } finally {
      mounted.unmount();
    }
  });
});
