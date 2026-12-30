import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseHTML } from 'linkedom';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MorphIconName } from '@/src/ui/components/FrMorphIcon.vue';

const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
let vueMod: typeof import('vue');
let FrMorphIcon: typeof import('@/src/ui/components/FrMorphIcon.vue').default;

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
  FrMorphIcon = (await import('@/src/ui/components/FrMorphIcon.vue')).default;
});

afterAll(() => {
  for (const [key, desc] of savedGlobals) {
    if (desc) Object.defineProperty(globalThis, key, desc);
    else Reflect.deleteProperty(globalThis, key);
  }
  savedGlobals.clear();
});

const ICON_COUNTS: Readonly<Record<MorphIconName, number>> = {
  copy: 2,
  eye: 2,
  play: 2,
  chevron: 1,
  pin: 1,
};

describe('src/ui/components/FrMorphIcon.vue', () => {
  it('renders all 5 semantic morph icon pairs across inactive and active states with custom sizes', async () => {
    const { createApp, h, nextTick, reactive } = vueMod;
    const host = document.createElement('div');
    document.body.appendChild(host);
    const props = reactive<{ name: MorphIconName; active?: boolean; size?: number }>({
      name: 'copy',
    });

    const app = createApp({
      render: () => h(FrMorphIcon, props),
    });
    app.mount(host);

    try {
      const names = Object.keys(ICON_COUNTS) as MorphIconName[];
      for (const name of names) {
        props.name = name;
        props.active = false;
        props.size = name === 'pin' ? 20 : 16;
        await nextTick();

        const svg = host.querySelector('svg')!;
        expect(svg.getAttribute('aria-hidden')).toBe('true');
        expect(svg.getAttribute('data-icon-name')).toBe(name);
        expect(svg.getAttribute('data-active')).toBe('false');
        expect(svg.getAttribute('width')).toBe(String(props.size));
        expect(svg.getAttribute('height')).toBe(String(props.size));
        expect(svg.classList.contains(`is-${name}`)).toBe(true);
        expect(svg.classList.contains('is-active')).toBe(false);
        expect(svg.querySelectorAll('.fr-morph-layer')).toHaveLength(ICON_COUNTS[name]);

        props.active = true;
        await nextTick();
        expect(svg.getAttribute('data-active')).toBe('true');
        expect(svg.classList.contains('is-active')).toBe(true);
      }
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it('keeps zero raw hex, zero static VNode hoisting, and dual reduced-motion guards', () => {
    const vueSource = readFileSync(resolve(__dirname, '../src/ui/components/FrMorphIcon.vue'), 'utf8');
    expect(vueSource).not.toMatch(/#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/u);
    expect(vueSource).toContain('v-for');
    expect(vueSource).toContain('prefers-reduced-motion: reduce');
    expect(vueSource).toContain(':root[data-reduced-motion="true"]');
    expect(vueSource).toContain(':host([data-reduced-motion="true"])');
    expect(vueSource).toContain('forced-colors: active');

    const magicCss = readFileSync(resolve(__dirname, '../src/ui/styles/magic-craft.css'), 'utf8');
    expect(magicCss).toContain('.fr-pattern-dots');
    expect(magicCss).toContain('.fr-pattern-grid');
    expect(magicCss).toContain('.fr-tactile-press');
    expect(magicCss).toContain('.fr-popover-origin');
    expect(magicCss).not.toMatch(/#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/u);
  });
});
