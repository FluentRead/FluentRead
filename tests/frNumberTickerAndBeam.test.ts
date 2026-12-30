import { parseHTML } from 'linkedom';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { BorderBeamTone } from '@/src/ui/components/FrBorderBeam.vue';
import type { AnimateSpringNumberOptions } from '@/src/ui/motion';

const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
let vueMod: typeof import('vue');
let FrBorderBeam: typeof import('@/src/ui/components/FrBorderBeam.vue').default;
let FrNumberTicker: typeof import('@/src/ui/components/FrNumberTicker.vue').default;
let motion: typeof import('@/src/ui/motion');

beforeAll(async () => {
  const { window: domWindow } = parseHTML('<!doctype html><html><body></body></html>');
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
  FrBorderBeam = (await import('@/src/ui/components/FrBorderBeam.vue')).default;
  FrNumberTicker = (await import('@/src/ui/components/FrNumberTicker.vue')).default;
  motion = await import('@/src/ui/motion');
});

afterAll(() => {
  for (const [key, desc] of savedGlobals) {
    if (desc) Object.defineProperty(globalThis, key, desc);
    else Reflect.deleteProperty(globalThis, key);
  }
  savedGlobals.clear();
});

function mountComponent<T extends Record<string, unknown>>(component: object, initialProps: T) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const props = vueMod.reactive({ ...initialProps }) as T;
  const app = vueMod.createApp({
    render: () => vueMod.h(component, props),
  });
  app.mount(host);
  return {
    host,
    props,
    unmount: () => {
      app.unmount();
      host.remove();
    },
  };
}

describe('src/ui/components/FrBorderBeam.vue', () => {
  it('renders masked beam tones, radius, clamped duration, and hides when inactive', async () => {
    const { nextTick } = vueMod;
    const mounted = mountComponent<{
      active?: boolean;
      tone?: BorderBeamTone;
      durationMs?: number;
      radius?: string;
    }>(FrBorderBeam, {
      active: true,
      tone: 'success',
      durationMs: 200,
      radius: '12px',
    });
    try {
      const beam = mounted.host.querySelector('.fr-border-beam')!;
      expect(beam.classList.contains('is-success')).toBe(true);
      expect(beam.getAttribute('aria-hidden')).toBe('true');
      expect(beam.getAttribute('style')).toMatch(/--fr-beam-duration:\s*600ms/);
      expect(beam.getAttribute('style')).toMatch(/border-radius:\s*12px/);

      Object.assign(mounted.props, { tone: 'info', durationMs: 3200 });
      await nextTick();
      expect(beam.classList.contains('is-info')).toBe(true);
      expect(beam.getAttribute('style')).toMatch(/--fr-beam-duration:\s*3200ms/);

      Object.assign(mounted.props, { active: false });
      await nextTick();
      expect(mounted.host.querySelector('.fr-border-beam')).toBeNull();
    } finally {
      mounted.unmount();
    }
  });
});

describe('src/ui/components/FrNumberTicker.vue', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('displays formatted tabular numbers, animates updates, preserves aria-label, and cancels on change/unmount', async () => {
    const { nextTick } = vueMod;
    const cancelSpy = vi.fn();
    let lastOptions: AnimateSpringNumberOptions | null = null;
    vi.spyOn(motion, 'animateSpringNumber').mockImplementation((options) => {
      lastOptions = options;
      return cancelSpy;
    });

    const mounted = mountComponent<{
      value: number;
      durationMs?: number;
      format?: (v: number) => string;
      ariaLabel?: string;
    }>(FrNumberTicker, { value: 1200 });
    try {
      const el = mounted.host.querySelector('.fr-number-ticker')!;
      expect(el.textContent).toBe((1200).toLocaleString());
      expect(el.getAttribute('aria-label')).toBe((1200).toLocaleString());

      Object.assign(mounted.props, {
        value: 2500,
        durationMs: 300,
        format: (v: number) => `${Math.round(v)} words`,
        ariaLabel: 'Total translated: 2500 words',
      });
      await nextTick();
      expect(el.getAttribute('aria-label')).toBe('Total translated: 2500 words');
      expect(lastOptions).not.toBeNull();
      lastOptions!.onUpdate(1850);
      await nextTick();
      expect(el.textContent).toBe('1850 words');

      // Second update cancels previous animation
      mounted.props.value = 3000;
      await nextTick();
      expect(cancelSpy).toHaveBeenCalledTimes(1);

      // Finishing clears active canceller so unmount does not call it again
      lastOptions!.onDone?.();
    } finally {
      mounted.unmount();
    }
    expect(cancelSpy).toHaveBeenCalledTimes(1);

    // Unmounting mid-animation cancels it
    const midMounted = mountComponent(FrNumberTicker, { value: 10 });
    midMounted.props.value = 20;
    await nextTick();
    midMounted.unmount();
    expect(cancelSpy).toHaveBeenCalledTimes(2);
  });
});
