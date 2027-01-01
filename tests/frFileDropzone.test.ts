import { parseHTML } from 'linkedom';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DropzoneState } from '@/src/ui/fileDropzone';

const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
let domWindow: ReturnType<typeof parseHTML>['window'];
let vueMod: typeof import('vue');
let FrFileDropzone: typeof import('@/src/ui/components/FrFileDropzone.vue').default;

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
  FrFileDropzone = (await import('@/src/ui/components/FrFileDropzone.vue')).default;
});

afterAll(() => {
  for (const [key, desc] of savedGlobals) {
    if (desc) Object.defineProperty(globalThis, key, desc);
    else Reflect.deleteProperty(globalThis, key);
  }
  savedGlobals.clear();
});

function makeFile(name: string, type = ''): File {
  return new File(['content'], name, { type });
}

function dispatchDrag(el: Element, type: string, dataTransfer?: unknown) {
  const event = new domWindow.Event(type, { bubbles: true, cancelable: true });
  if (dataTransfer !== undefined) {
    Object.defineProperty(event, 'dataTransfer', { value: dataTransfer, configurable: true });
  }
  el.dispatchEvent(event);
}

function dispatchKey(el: Element, key: string) {
  const event = new domWindow.Event('keydown', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'key', { value: key, configurable: true });
  el.dispatchEvent(event);
}

function mountDropzone(initialProps: {
  accept?: string;
  multiple?: boolean;
  disabled?: boolean;
  busy?: boolean;
  hint?: string;
  browseLabel?: string;
  dragAcceptLabel?: string;
  dragRejectLabel?: string;
}) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const props = vueMod.reactive({ ...initialProps });
  const filesEvents: File[][] = [];
  const rejectEvents: File[][] = [];
  const stateEvents: DropzoneState[] = [];

  const app = vueMod.createApp({
    render: () =>
      vueMod.h(FrFileDropzone, {
        ...props,
        onFiles: (files: File[]) => filesEvents.push(files),
        onReject: (files: File[]) => rejectEvents.push(files),
        onStateChange: (state: DropzoneState) => stateEvents.push(state),
      }),
  });
  app.mount(host);

  return {
    host,
    props,
    filesEvents,
    rejectEvents,
    stateEvents,
    unmount: () => {
      app.unmount();
      host.remove();
    },
  };
}

describe('src/ui/components/FrFileDropzone.vue', () => {
  it('handles keyboard/click picker triggers, drag accept/reject states, and emits accepted/rejected files', async () => {
    const { nextTick } = vueMod;
    const mounted = mountDropzone({
      accept: '.json,application/json',
      multiple: false,
    });
    try {
      const zone = mounted.host.querySelector('[role="button"]')!;
      const input = mounted.host.querySelector('input[type="file"]') as HTMLInputElement;
      const clickSpy = vi.spyOn(input, 'click').mockImplementation(() => undefined);

      expect(zone.getAttribute('data-state')).toBe('idle');
      zone.dispatchEvent(new domWindow.Event('click', { bubbles: true }));
      dispatchKey(zone, 'Enter');
      dispatchKey(zone, ' ');
      expect(clickSpy).toHaveBeenCalledTimes(3);

      // Synthetic clicks on the hidden file input must not bubble back into openPicker()
      input.dispatchEvent(new domWindow.Event('click', { bubbles: true }));
      expect(clickSpy).toHaveBeenCalledTimes(3);

      // Drag enter with accepted MIME shows beam & accept label
      dispatchDrag(zone, 'dragenter', {
        items: [{ kind: 'file', type: 'application/json' }],
        dropEffect: 'none',
      });
      await nextTick();
      expect(zone.getAttribute('data-state')).toBe('drag-accept');
      expect(mounted.host.querySelector('.fr-border-beam')).not.toBeNull();
      expect(mounted.stateEvents[0]).toBe('drag-accept');

      // Drag over with rejected MIME switches to reject state
      dispatchDrag(zone, 'dragover', {
        items: [{ kind: 'file', type: 'image/png' }],
        dropEffect: 'none',
      });
      await nextTick();
      expect(zone.getAttribute('data-state')).toBe('drag-reject');
      expect(mounted.host.querySelector('.fr-border-beam')).toBeNull();

      dispatchDrag(zone, 'dragleave');
      await nextTick();
      expect(zone.getAttribute('data-state')).toBe('idle');

      // Drop accepted + rejected files
      const good = makeFile('settings.json', 'application/json');
      const bad = makeFile('notes.txt', 'text/plain');
      dispatchDrag(zone, 'drop', { files: [good, bad] });
      await nextTick();
      expect(mounted.filesEvents[0]).toEqual([good]);
      expect(mounted.rejectEvents[0]).toEqual([bad]);

      // File input change with empty list does nothing
      Object.defineProperty(input, 'files', { value: [], configurable: true });
      input.dispatchEvent(new domWindow.Event('change', { bubbles: true }));
      await nextTick();
      expect(mounted.filesEvents).toHaveLength(1);

      // File input change with rejected-only file switches to error state
      Object.defineProperty(input, 'files', { value: [bad], configurable: true });
      input.dispatchEvent(new domWindow.Event('change', { bubbles: true }));
      await nextTick();
      expect(zone.getAttribute('data-state')).toBe('error');
      expect(mounted.rejectEvents[1]).toEqual([bad]);

      // Prop updates sync controller
      Object.assign(mounted.props, {
        accept: '.txt',
        multiple: true,
        hint: 'Custom hint',
        browseLabel: 'Pick file',
        dragAcceptLabel: 'Drop it',
        dragRejectLabel: 'Nope',
      });
      await nextTick();
      expect(zone.textContent).toContain('Nope');
      Object.defineProperty(input, 'files', { value: [bad], configurable: true });
      input.dispatchEvent(new domWindow.Event('change', { bubbles: true }));
      await nextTick();
      expect(zone.getAttribute('data-state')).toBe('idle');
      expect(zone.textContent).toContain('Custom hint');
      expect(zone.textContent).toContain('Pick file');

      // Busy disables picker trigger and sets aria-busy
      Object.assign(mounted.props, { busy: true });
      await nextTick();
      expect(zone.getAttribute('aria-busy')).toBe('true');
      zone.dispatchEvent(new domWindow.Event('click', { bubbles: true }));
      expect(clickSpy).toHaveBeenCalledTimes(3);

      // Disabled ignores all interactions
      Object.assign(mounted.props, { busy: false, disabled: true });
      await nextTick();
      expect(zone.getAttribute('tabindex')).toBe('-1');
      expect(zone.getAttribute('aria-disabled')).toBe('true');
      dispatchDrag(zone, 'dragenter', { items: [{ kind: 'file', type: 'text/plain' }] });
      dispatchDrag(zone, 'dragover', { items: [{ kind: 'file', type: 'text/plain' }] });
      dispatchDrag(zone, 'dragleave');
      dispatchDrag(zone, 'drop', { files: [bad] });
      await nextTick();
      expect(zone.getAttribute('data-state')).toBe('idle');
    } finally {
      mounted.unmount();
    }
  });
});
