import { parseHTML } from 'linkedom';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ThemeToggleMode, ThemeToggleSize } from '@/src/ui/components/FrThemeToggle.vue';

const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
let domWindow: ReturnType<typeof parseHTML>['window'];
let vueMod: typeof import('vue');
let FrThemeToggle: typeof import('@/src/ui/components/FrThemeToggle.vue').default;
let motion: typeof import('@/src/ui/motion');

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
  FrThemeToggle = (await import('@/src/ui/components/FrThemeToggle.vue')).default;
  motion = await import('@/src/ui/motion');
});

afterAll(() => {
  for (const [key, desc] of savedGlobals) {
    if (desc) Object.defineProperty(globalThis, key, desc);
    else Reflect.deleteProperty(globalThis, key);
  }
  savedGlobals.clear();
});

function emitClick(el: Element, init: { clientX?: number; clientY?: number; shiftKey?: boolean; altKey?: boolean } = {}) {
  const ev = new domWindow.Event('click', { bubbles: true, cancelable: true });
  for (const [k, v] of Object.entries({ clientX: 0, clientY: 0, shiftKey: false, altKey: false, ...init })) {
    Object.defineProperty(ev, k, { value: v, configurable: true });
  }
  el.dispatchEvent(ev);
}

function mountToggle(initialProps: {
  isDark: boolean;
  mode?: ThemeToggleMode;
  size?: ThemeToggleSize;
  label?: string;
  showAutoDot?: boolean;
}) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const props = vueMod.reactive({ ...initialProps });
  const emittedMode: ThemeToggleMode[] = [];
  const emittedToggle: ThemeToggleMode[] = [];

  const app = vueMod.createApp({
    render: () =>
      vueMod.h(FrThemeToggle, {
        ...props,
        'onUpdate:mode': (next: ThemeToggleMode) => emittedMode.push(next),
        onToggle: (next: ThemeToggleMode) => emittedToggle.push(next),
      }),
  });
  app.mount(host);

  return {
    host,
    props,
    emittedMode,
    emittedToggle,
    unmount: () => {
      app.unmount();
      host.remove();
    },
  };
}

describe('src/ui/components/FrThemeToggle.vue', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('always flips effective light/dark on single click and supports Shift/Alt reset to auto', async () => {
    const { nextTick } = vueMod;
    const transitionSpy = vi.spyOn(motion, 'triggerThemeViewTransition').mockImplementation(async (options) => {
      await options.update();
    });

    const mounted = mountToggle({ isDark: false, mode: 'light', size: 'md' });
    try {
      const btn = mounted.host.querySelector('button')!;
      expect(btn.getAttribute('aria-pressed')).toBe('false');
      expect(btn.getAttribute('aria-label')).toContain('深色');
      expect(mounted.host.querySelector('.fr-theme-auto-dot')).toBeNull();

      // Light -> Dark
      emitClick(btn, { clientX: 120, clientY: 24 });
      await nextTick();
      expect(mounted.emittedMode[0]).toBe('dark');
      expect(mounted.emittedToggle[0]).toBe('dark');
      expect(transitionSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ origin: { x: 120, y: 24 } }),
      );

      // Dark -> Light with keyboard/zero-coordinate click (falls back to button center via origin: null)
      Object.assign(mounted.props, { isDark: true, mode: 'dark', size: 'sm' });
      await nextTick();
      expect(btn.classList.contains('is-sm')).toBe(true);
      expect(btn.classList.contains('is-dark')).toBe(true);
      expect(btn.getAttribute('aria-label')).toContain('浅色');
      emitClick(btn, { clientX: 0, clientY: 0 });
      await nextTick();
      expect(mounted.emittedMode[1]).toBe('light');
      expect(transitionSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ origin: null }),
      );

      // Auto mode displays indicator dot & auto badge in title; Shift+Click resets to auto
      Object.assign(mounted.props, { isDark: false, mode: 'auto', showAutoDot: true });
      await nextTick();
      expect(mounted.host.querySelector('.fr-theme-auto-dot')).not.toBeNull();
      expect(btn.getAttribute('title')).toContain('自动');
      emitClick(btn, { shiftKey: true });
      await nextTick();
      expect(mounted.emittedMode[2]).toBe('auto');

      // Alt+Click also resets to auto
      emitClick(btn, { altKey: true });
      await nextTick();
      expect(mounted.emittedMode[3]).toBe('auto');

      // Custom label overrides default i18n label; showAutoDot false hides dot
      Object.assign(mounted.props, { label: 'Custom toggle', showAutoDot: false });
      await nextTick();
      expect(btn.getAttribute('aria-label')).toBe('Custom toggle');
      expect(mounted.host.querySelector('.fr-theme-auto-dot')).toBeNull();
    } finally {
      mounted.unmount();
    }
  });
});
