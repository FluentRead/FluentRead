import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseHTML } from 'linkedom';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { effectScope, nextTick, ref } from 'vue';
import {
  animateSpringNumber,
  createMagicSpotlightController,
  isReducedMotionActive,
  triggerThemeViewTransition,
  useMagicSpotlight,
} from '@/src/ui/motion';
import {
  createDropzoneController,
  inspectDragItems,
  isFileAccepted,
  matchesAcceptRule,
  parseAcceptRules,
  validateFiles,
} from '@/src/ui/fileDropzone';

const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
let domWindow: ReturnType<typeof parseHTML>['window'];

function installGlobal(key: string, value: unknown) {
  if (!savedGlobals.has(key)) {
    savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}

beforeAll(() => {
  const parsed = parseHTML('<!doctype html><html><body></body></html>');
  domWindow = parsed.window;
  installGlobal('window', domWindow);
  installGlobal('document', domWindow.document);
  installGlobal('Element', domWindow.Element);
  installGlobal('HTMLElement', domWindow.HTMLElement);
  installGlobal('Node', domWindow.Node);
  installGlobal('Event', domWindow.Event);
  if (typeof domWindow.matchMedia !== 'function') {
    Object.defineProperty(domWindow, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => undefined,
        removeListener: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        dispatchEvent: () => false,
      }),
    });
  }
});

afterAll(() => {
  for (const [key, desc] of savedGlobals) {
    if (desc) Object.defineProperty(globalThis, key, desc);
    else Reflect.deleteProperty(globalThis, key);
  }
  savedGlobals.clear();
});

function mockMatchMedia(matchesMap: Record<string, boolean>) {
  return vi.spyOn(domWindow, 'matchMedia').mockImplementation((query: string) => ({
    matches: Boolean(matchesMap[query]),
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

function makeFile(name: string, type = ''): File {
  return new File(['demo'], name, { type });
}

function makeDragEvent(dataTransfer: Partial<DataTransfer> | null): DragEvent {
  return { dataTransfer } as unknown as DragEvent;
}

describe('src/ui/motion', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.documentElement.removeAttribute('data-reduced-motion');
    Reflect.deleteProperty(document, 'startViewTransition');
    Reflect.deleteProperty(document.documentElement, 'animate');
  });

  it('detects reduced motion from media query, root attribute, ancestor attribute, and Shadow DOM host', () => {
    mockMatchMedia({});
    expect(isReducedMotionActive()).toBe(false);

    mockMatchMedia({ '(prefers-reduced-motion: reduce)': true });
    expect(isReducedMotionActive()).toBe(true);

    mockMatchMedia({});
    document.documentElement.setAttribute('data-reduced-motion', 'true');
    expect(isReducedMotionActive()).toBe(true);
    document.documentElement.removeAttribute('data-reduced-motion');

    const outer = document.createElement('div');
    const inner = document.createElement('span');
    outer.setAttribute('data-reduced-motion', 'true');
    outer.appendChild(inner);
    expect(isReducedMotionActive(inner)).toBe(true);

    const host = document.createElement('div');
    const shadowChild = document.createElement('button');
    Object.defineProperty(shadowChild, 'getRootNode', {
      configurable: true,
      value: () => ({ host }),
    });
    expect(isReducedMotionActive(shadowChild)).toBe(false);

    host.setAttribute('data-reduced-motion', 'true');
    expect(isReducedMotionActive(shadowChild)).toBe(true);

    const plain = document.createElement('div');
    expect(isReducedMotionActive(plain)).toBe(false);

    // SSR / missing globals safety
    const origWin = globalThis.window;
    const origDoc = globalThis.document;
    vi.stubGlobal('window', undefined);
    vi.stubGlobal('document', undefined);
    try {
      expect(isReducedMotionActive()).toBe(false);
    } finally {
      vi.stubGlobal('window', origWin);
      vi.stubGlobal('document', origDoc);
    }
  });

  it('animates numbers across rAF frames, snaps under reduced motion/equal/zero duration, and cancels cleanly', () => {
    mockMatchMedia({});
    const updates: number[] = [];
    const onDone = vi.fn();

    // Equal values snap immediately
    animateSpringNumber({ from: 10, to: 10, onUpdate: (v) => updates.push(v), onDone });
    expect(updates).toEqual([10]);
    expect(onDone).toHaveBeenCalledTimes(1);

    // Non-positive duration snaps immediately
    updates.length = 0;
    onDone.mockClear();
    animateSpringNumber({ from: 0, to: 50, durationMs: 0, onUpdate: (v) => updates.push(v), onDone });
    expect(updates).toEqual([50]);
    expect(onDone).toHaveBeenCalledTimes(1);

    // Normal rAF progression
    const callbacks: FrameRequestCallback[] = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origCaf = globalThis.cancelAnimationFrame;
    const rafSpy = vi.fn((cb: FrameRequestCallback) => {
      callbacks.push(cb);
      return callbacks.length;
    });
    const cafSpy = vi.fn();
    vi.stubGlobal('requestAnimationFrame', rafSpy);
    vi.stubGlobal('cancelAnimationFrame', cafSpy);
    try {
      updates.length = 0;
      onDone.mockClear();
      const cancel = animateSpringNumber({
        from: 0,
        to: 100,
        durationMs: 200,
        onUpdate: (v) => updates.push(v),
        onDone,
      });
      expect(rafSpy).toHaveBeenCalledTimes(1);
      callbacks.shift()!(1000);
      callbacks.shift()!(1100);
      expect(updates.length).toBe(2);
      expect(updates[0]).toBe(0);
      expect(updates[1]).toBeGreaterThan(50);
      expect(updates[1]).toBeLessThan(100);
      callbacks.shift()!(1250);
      expect(updates.at(-1)).toBe(100);
      expect(onDone).toHaveBeenCalledTimes(1);
      cancel();

      // Cancel mid-flight
      updates.length = 0;
      onDone.mockClear();
      const cancelMid = animateSpringNumber({
        from: 10,
        to: 90,
        durationMs: 200,
        onUpdate: (v) => updates.push(v),
        onDone,
      });
      const pendingCb = callbacks.shift()!;
      cancelMid();
      expect(cafSpy).toHaveBeenCalledTimes(1);
      pendingCb(2000);
      expect(updates).toEqual([]);
      expect(onDone).not.toHaveBeenCalled();

      // Reduced motion snaps immediately
      document.documentElement.setAttribute('data-reduced-motion', 'true');
      const rmCancel = animateSpringNumber({ from: 1, to: 5, onUpdate: (v) => updates.push(v), onDone });
      rmCancel();
      expect(updates).toEqual([5]);
      expect(onDone).toHaveBeenCalledTimes(1);

      // Missing rAF snaps immediately
      document.documentElement.removeAttribute('data-reduced-motion');
      vi.stubGlobal('requestAnimationFrame', undefined);
      updates.length = 0;
      animateSpringNumber({ from: 2, to: 8, onUpdate: (v) => updates.push(v) });
      expect(updates).toEqual([8]);
    } finally {
      vi.stubGlobal('requestAnimationFrame', origRaf);
      vi.stubGlobal('cancelAnimationFrame', origCaf);
    }
  });

  it('runs circular View Transitions when supported and falls back cleanly otherwise', async () => {
    mockMatchMedia({});
    Object.defineProperty(domWindow, 'innerWidth', { configurable: true, writable: true, value: 800 });
    Object.defineProperty(domWindow, 'innerHeight', { configurable: true, writable: true, value: 600 });
    const update = vi.fn();

    // Unsupported browser fallback
    await triggerThemeViewTransition({ update });
    expect(update).toHaveBeenCalledTimes(1);

    // Missing document fallback (SSR)
    const origDoc = globalThis.document;
    vi.stubGlobal('document', undefined);
    try {
      await triggerThemeViewTransition({ update });
    } finally {
      vi.stubGlobal('document', origDoc);
    }
    expect(update).toHaveBeenCalledTimes(2);

    // Reduced motion fallback even when API exists
    const startViewTransition = vi.fn();
    Object.defineProperty(document, 'startViewTransition', {
      configurable: true,
      writable: true,
      value: startViewTransition,
    });
    document.documentElement.setAttribute('data-reduced-motion', 'true');
    await triggerThemeViewTransition({ update });
    expect(startViewTransition).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(3);

    // Supported transition with explicit origin and element origin
    document.documentElement.removeAttribute('data-reduced-motion');
    const animate = vi.fn();
    Object.defineProperty(document.documentElement, 'animate', {
      configurable: true,
      writable: true,
      value: animate,
    });
    startViewTransition.mockImplementation((cb: () => void | Promise<void>) => {
      void cb();
      return {
        ready: Promise.resolve(),
        finished: Promise.resolve(),
      };
    });

    await triggerThemeViewTransition({ update, origin: { x: 40, y: 20 }, durationMs: 300 });
    expect(animate).toHaveBeenCalledTimes(1);

    const btn = document.createElement('button');
    vi.spyOn(btn, 'getBoundingClientRect').mockReturnValue({
      left: 10,
      top: 20,
      width: 30,
      height: 20,
      right: 40,
      bottom: 40,
      x: 10,
      y: 20,
      toJSON: () => ({}),
    });
    await triggerThemeViewTransition({ update, sourceEl: btn });
    expect(animate).toHaveBeenCalledTimes(2);

    // Viewport center origin and animate absent
    Reflect.deleteProperty(document.documentElement, 'animate');
    await triggerThemeViewTransition({ update });
    expect(startViewTransition).toHaveBeenCalledTimes(3);

    // Aborted ready/finished promises are ignored cleanly
    startViewTransition.mockImplementationOnce((cb: () => void | Promise<void>) => {
      void cb();
      return {
        ready: Promise.reject(new Error('skipped')),
        finished: Promise.reject(new Error('aborted')),
      };
    });
    await expect(triggerThemeViewTransition({ update, origin: { x: 0, y: 0 } })).resolves.toBeUndefined();
  });

  it('tracks spotlight coordinates via coalesced rAF, skips coarse/reduced motion, and cleans up via composable', async () => {
    const emitPointer = (el: HTMLElement, type: string, init: Record<string, number> = {}) => {
      const ev = new domWindow.Event(type, { bubbles: true });
      for (const [k, v] of Object.entries(init)) {
        Object.defineProperty(ev, k, { value: v, configurable: true });
      }
      el.dispatchEvent(ev);
    };

    // Coarse pointer skips attachment
    mockMatchMedia({ '(any-pointer: coarse)': true });
    const coarseEl = document.createElement('div');
    const coarseCtrl = createMagicSpotlightController(coarseEl);
    emitPointer(coarseEl, 'pointermove', { clientX: 25, clientY: 35 });
    expect(coarseEl.getAttribute('data-spot-active')).toBeNull();
    coarseCtrl.dispose();

    // Fine pointer coalesces rapid pointermove into a single rAF flush
    mockMatchMedia({});
    const callbacks: FrameRequestCallback[] = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origCaf = globalThis.cancelAnimationFrame;
    const rafSpy = vi.fn((cb: FrameRequestCallback) => {
      callbacks.push(cb);
      return callbacks.length;
    });
    const cafSpy = vi.fn();
    vi.stubGlobal('requestAnimationFrame', rafSpy);
    vi.stubGlobal('cancelAnimationFrame', cafSpy);
    try {
      const card = document.createElement('div');
      vi.spyOn(card, 'getBoundingClientRect').mockReturnValue({
        left: 10,
        top: 20,
        width: 200,
        height: 100,
        right: 210,
        bottom: 120,
        x: 10,
        y: 20,
        toJSON: () => ({}),
      });

      const ctrl = createMagicSpotlightController(card);
      emitPointer(card, 'pointermove', { clientX: 50, clientY: 60 });
      emitPointer(card, 'pointermove', { clientX: 80, clientY: 90 });
      expect(callbacks).toHaveLength(1);
      callbacks.shift()!(16);
      expect(card.style.getPropertyValue('--fr-spot-x')).toBe('70px');
      expect(card.style.getPropertyValue('--fr-spot-y')).toBe('70px');
      expect(card.getAttribute('data-spot-active')).toBe('true');

      // pointerleave clears pending frame and attribute
      emitPointer(card, 'pointermove', { clientX: 20, clientY: 30 });
      emitPointer(card, 'pointerleave');
      expect(cafSpy).toHaveBeenCalledTimes(1);
      expect(card.getAttribute('data-spot-active')).toBeNull();

      // Reduced motion during pointermove clears state
      card.setAttribute('data-spot-active', 'true');
      document.documentElement.setAttribute('data-reduced-motion', 'true');
      emitPointer(card, 'pointermove', { clientX: 40, clientY: 40 });
      expect(card.getAttribute('data-spot-active')).toBeNull();
      document.documentElement.removeAttribute('data-reduced-motion');

      // Fallback when requestAnimationFrame is unavailable
      vi.stubGlobal('requestAnimationFrame', undefined);
      emitPointer(card, 'pointermove', { clientX: 30, clientY: 40 });
      expect(card.style.getPropertyValue('--fr-spot-x')).toBe('20px');
      expect(card.getAttribute('data-spot-active')).toBe('true');

      ctrl.dispose();
      expect(card.getAttribute('data-spot-active')).toBeNull();

      // useMagicSpotlight handles null, mount, swap, and scope dispose
      const targetRef = ref<HTMLElement | null>(null);
      const scope = effectScope();
      scope.run(() => {
        useMagicSpotlight(targetRef);
      });
      targetRef.value = card;
      await nextTick();
      targetRef.value = null;
      await nextTick();
      scope.stop();
    } finally {
      vi.stubGlobal('requestAnimationFrame', origRaf);
      vi.stubGlobal('cancelAnimationFrame', origCaf);
    }
  });

  it('ships magic-craft.css with zero raw hex values and dual reduced-motion guards', () => {
    const css = readFileSync(resolve(__dirname, '../src/ui/styles/magic-craft.css'), 'utf8');
    expect(css).not.toMatch(/#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/u);
    expect(css).toContain('prefers-reduced-motion: reduce');
    expect(css).toContain(':root[data-reduced-motion="true"]');
    expect(css).toContain(':host([data-reduced-motion="true"])');
    expect(css).toContain('forced-colors: active');
    expect(css).toContain('any-pointer: coarse');
  });
});

describe('src/ui/fileDropzone', () => {
  it('parses accept rules and validates extensions, MIME types, wildcards, and multiple flag', () => {
    expect(parseAcceptRules()).toEqual([]);
    expect(parseAcceptRules(' .JSON , application/json , image/* , ')).toEqual([
      '.json',
      'application/json',
      'image/*',
    ]);

    expect(matchesAcceptRule({}, '')).toBe(true);
    expect(matchesAcceptRule({}, '*/*')).toBe(true);
    expect(matchesAcceptRule({ name: 'backup.JSON' }, '.json')).toBe(true);
    expect(matchesAcceptRule({}, '.json')).toBe(false);
    expect(matchesAcceptRule({ type: 'image/png' }, 'image/*')).toBe(true);
    expect(matchesAcceptRule({}, 'image/*')).toBe(false);
    expect(matchesAcceptRule({ type: 'application/pdf' }, 'application/pdf')).toBe(true);
    expect(matchesAcceptRule({ type: 'text/plain' }, 'application/pdf')).toBe(false);

    expect(isFileAccepted(makeFile('any.bin'))).toBe(true);
    expect(isFileAccepted(makeFile('a.json', 'text/plain'), '.json,application/json')).toBe(true);
    expect(isFileAccepted(makeFile('a.txt', 'text/plain'), '.json,application/json')).toBe(false);

    const f1 = makeFile('one.json', 'application/json');
    const f2 = makeFile('two.json', 'application/json');
    const f3 = makeFile('bad.txt', 'text/plain');
    expect(validateFiles([f1, f2, f3], '.json', true)).toEqual({
      accepted: [f1, f2],
      rejected: [f3],
    });
    expect(validateFiles([f1, f2, f3], '.json', false)).toEqual({
      accepted: [f1],
      rejected: [f2, f3],
    });
  });

  it('inspects DataTransfer items and files cleanly', () => {
    expect(inspectDragItems(null, '.json')).toBe('empty');
    expect(inspectDragItems({ items: [], files: [] } as unknown as DataTransfer, '.json')).toBe('empty');
    expect(
      inspectDragItems(
        { items: [{ kind: 'string', type: 'text/plain' }] } as unknown as DataTransfer,
        '.json',
      ),
    ).toBe('empty');
    expect(
      inspectDragItems(
        { items: [{ kind: 'file', type: 'application/json' }] } as unknown as DataTransfer,
      ),
    ).toBe('accept');
    expect(
      inspectDragItems(
        { items: [{ kind: 'file', type: '' }] } as unknown as DataTransfer,
        '.json',
      ),
    ).toBe('accept');
    expect(
      inspectDragItems(
        { items: [{ kind: 'file', type: 'application/json' }] } as unknown as DataTransfer,
        'application/json',
      ),
    ).toBe('accept');
    expect(
      inspectDragItems(
        { items: [{ kind: 'file', type: 'image/png' }] } as unknown as DataTransfer,
        'application/json',
      ),
    ).toBe('reject');
    expect(
      inspectDragItems(
        { items: [], files: [makeFile('ok.json', 'application/json')] } as unknown as DataTransfer,
        '.json',
      ),
    ).toBe('accept');
    expect(
      inspectDragItems(
        { items: [], files: [makeFile('bad.png', 'image/png')] } as unknown as DataTransfer,
        '.json',
      ),
    ).toBe('reject');
  });

  it('tracks nested dragenter/dragleave depth, busy/error states, and drop validation', () => {
    const busyCtrl = createDropzoneController({ busy: true });
    expect(busyCtrl.getState()).toBe('busy');
    expect(busyCtrl.handleDragEnter(makeDragEvent(null))).toBe('busy');
    expect(busyCtrl.handleDragOver(makeDragEvent(null))).toBe('busy');
    expect(busyCtrl.handleDrop(makeDragEvent(null))).toEqual({
      state: 'busy',
      result: { accepted: [], rejected: [] },
    });
    busyCtrl.reset();
    expect(busyCtrl.getState()).toBe('busy');
    busyCtrl.setBusy(false);
    expect(busyCtrl.getState()).toBe('idle');

    const errorCtrl = createDropzoneController({ error: true });
    expect(errorCtrl.getState()).toBe('error');
    errorCtrl.reset();
    expect(errorCtrl.getState()).toBe('idle');

    const ctrl = createDropzoneController({ accept: '.json,application/json', multiple: false });
    expect(ctrl.getState()).toBe('idle');

    const acceptTransfer = {
      items: [{ kind: 'file', type: 'application/json' }],
      dropEffect: 'none',
    } as unknown as DataTransfer;
    const rejectTransfer = {
      items: [{ kind: 'file', type: 'image/png' }],
      dropEffect: 'none',
    } as unknown as DataTransfer;

    expect(ctrl.handleDragEnter(makeDragEvent(acceptTransfer))).toBe('drag-accept');
    expect(acceptTransfer.dropEffect).toBe('copy');
    // Nested enter with non-file item keeps depth at 2 and returns base state
    expect(
      ctrl.handleDragEnter(
        makeDragEvent({ items: [{ kind: 'string', type: 'text/plain' }] } as unknown as DataTransfer),
      ),
    ).toBe('idle');
    // First leave keeps depth at 1 (no reset yet)
    expect(ctrl.handleDragLeave()).toBe('idle');
    expect(ctrl.handleDragOver(makeDragEvent(null))).toBe('idle');
    expect(ctrl.handleDragOver(makeDragEvent(rejectTransfer))).toBe('drag-reject');
    expect(rejectTransfer.dropEffect).toBe('none');
    // Second leave resets depth to 0
    expect(ctrl.handleDragLeave()).toBe('idle');

    // Drop with no dataTransfer
    expect(ctrl.handleDrop(makeDragEvent(null))).toEqual({
      state: 'idle',
      result: { accepted: [], rejected: [] },
    });

    // Drop only rejected file enters error state
    const badFile = makeFile('bad.txt', 'text/plain');
    expect(ctrl.handleDrop(makeDragEvent({ files: [badFile] } as unknown as DataTransfer))).toEqual({
      state: 'error',
      result: { accepted: [], rejected: [badFile] },
    });

    ctrl.setError(false);
    expect(ctrl.getState()).toBe('idle');
    ctrl.setAccept('.txt');
    ctrl.setMultiple(true);
    const okTxt = makeFile('ok.txt', 'text/plain');
    expect(ctrl.handleDrop(makeDragEvent({ files: [okTxt] } as unknown as DataTransfer))).toEqual({
      state: 'idle',
      result: { accepted: [okTxt], rejected: [] },
    });

    // setBusy(false) while not currently busy is a no-op on state
    ctrl.setError(true);
    ctrl.setBusy(false);
    expect(ctrl.getState()).toBe('error');
    // setBusy(true) clears drag depth and forces busy
    ctrl.setBusy(true);
    expect(ctrl.getState()).toBe('busy');
    ctrl.setError(false);
    expect(ctrl.getState()).toBe('busy');
  });
});
