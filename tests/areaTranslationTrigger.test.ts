import {afterEach, describe, expect, it, vi} from 'vitest';
import {mountAreaTranslator} from './helpers/areaTranslatorHarness';
import AreaTranslator from '@/src/features/area-translation/ui/AreaTranslator.vue';
import {claimPointerSelectionSession} from '@/src/shared/dom/pointerSelectionSession';
import {shouldStartAreaTranslationFromHotkey} from '@/src/features/area-translation/content/areaHotkey';

let close: (() => void) | undefined;
afterEach(() => {close?.(); vi.unstubAllGlobals();});
function mountTranslator() {
  const fixture = mountAreaTranslator(AreaTranslator); close = fixture.unmount;
  const {config, document} = fixture;
  const press = (overrides: Record<string, unknown> = {}) => {
    const target = overrides.target ?? document.activeElement ?? document.body;
    const event = {
      isTrusted: true, key: 'Z', code: 'KeyZ', shiftKey: true, ctrlKey: false, altKey: false, metaKey: false,
      repeat: false, isComposing: false, target, composedPath: () => [target, document.body, document],
      preventDefault: vi.fn(), ...overrides,
    };
    // 快捷键由无 DOM 的内容入口判断，组件只接收已授权的启动请求。
    if (shouldStartAreaTranslationFromHotkey(event as unknown as KeyboardEvent,
      config as unknown as Parameters<typeof shouldStartAreaTranslationFromHotkey>[1], document as unknown as Document)) {
      event.preventDefault();
      fixture.beginSelection();
    }
    return event;
  };
  return {...fixture, press};
}

describe('圈选翻译快捷键触发', () => {
  it('未确认的圈选与另一种指针选取互斥，已释放的旧会话不影响下一轮', () => {
    const f = mountTranslator();
    const cancelTextSelection = vi.fn();
    const releaseText = claimPointerSelectionSession(cancelTextSelection);
    f.beginSelection();
    expect(cancelTextSelection).toHaveBeenCalledOnce();
    releaseText();
    const cancelNext = vi.fn();
    const releaseNext = claimPointerSelectionSession(cancelNext);
    expect(f.state.phase).toBe('idle');
    f.state.clearResult();
    f.beginSelection();
    expect(cancelNext).toHaveBeenCalledOnce();
    releaseNext();
  });

  it('默认 Shift+Z 在正文按下时进入选区模式，Esc 退出', () => {
    const f = mountTranslator();
    const event = f.press();
    expect(f.state.phase).toBe('selecting');
    expect(event.preventDefault).toHaveBeenCalled();
    f.state.handleKeydown({isTrusted: true, key: 'Escape', preventDefault: vi.fn()});
    expect(f.state.phase).toBe('idle');
  });

  it('焦点停在播放器、带 tabindex 的容器或按钮上时仍然触发', () => {
    const f = mountTranslator();
    const focusable = f.document.createElement('div');
    focusable.setAttribute('tabindex', '-1');
    for (const element of [focusable, f.document.createElement('video'), f.document.createElement('button'), f.document.createElement('a')]) {
      f.state.clearResult();
      f.focus(element);
      f.press();
      expect(f.state.phase, element.tagName).toBe('selecting');
    }
  });

  it('正在输入文字时不抢按键，包括 contenteditable、ARIA 输入框和 ShadowRoot 内的输入', () => {
    const f = mountTranslator();
    const editable = f.document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    const ariaInput = f.document.createElement('div');
    ariaInput.setAttribute('role', 'textbox');
    const openHost = f.document.createElement('div');
    const shadowInput = f.document.createElement('input');
    Object.defineProperty(openHost, 'shadowRoot', {value: {activeElement: shadowInput}});
    // 封闭 ShadowRoot 只把宿主暴露为 activeElement；宿主自身不可聚焦，按输入保守处理。
    const closedHost = f.document.createElement('div');
    const customElement = f.document.createElement('my-editor');
    for (const element of [
      f.document.createElement('input'), f.document.createElement('textarea'), f.document.createElement('select'),
      editable, ariaInput, openHost, closedHost, customElement,
    ]) {
      f.focus(element);
      f.press();
      expect(f.state.phase, element.tagName).toBe('idle');
    }
  });

  it('按自定义快捷键触发，原默认组合键不再接管按键', () => {
    const f = mountTranslator();
    f.config.selectionAreaHotkey = 'custom';
    f.config.customSelectionAreaHotkey = 'Alt+X';
    f.press();
    expect(f.state.phase).toBe('idle');
    f.press({key: 'x', code: 'KeyX', shiftKey: false, altKey: true});
    expect(f.state.phase).toBe('selecting');
    f.state.clearResult();
    f.config.selectionAreaHotkey = 'Shift+X';
    f.press({key: 'X', code: 'KeyX'});
    expect(f.state.phase).toBe('selecting');
  });

  it('合成事件、重复按键、输入法组合和功能关闭都不会进入选区模式', () => {
    const f = mountTranslator();
    for (const overrides of [{isTrusted: false}, {repeat: true}, {isComposing: true}, {key: 'a', code: 'KeyA'}]) {
      f.press(overrides);
      expect(f.state.phase).toBe('idle');
    }
    f.config.selectionAreaEnabled = false;
    f.press();
    expect(f.state.phase).toBe('idle');
    f.config.selectionAreaEnabled = true;
    f.config.on = false;
    f.press();
    expect(f.state.phase).toBe('idle');
  });

  it('页面自身的滚动不关闭刚打开的选区，只重置进行中的拖拽', () => {
    const f = mountTranslator();
    f.press();
    f.state.handleViewportChange({target: f.document.body});
    expect(f.state.phase).toBe('selecting');
    const pointer = {isTrusted: true, button: 0, pointerId: 3, clientX: 20, clientY: 30, target: f.document.body, preventDefault: vi.fn(), stopPropagation: vi.fn()};
    f.state.handlePointerdown(pointer);
    f.state.handlePointermove({...pointer, clientX: 120, clientY: 130});
    expect(f.state.selectionRect).toEqual({left: 20, top: 30, width: 100, height: 100});
    f.state.handleViewportChange({target: f.document.body});
    expect(f.state.phase).toBe('selecting');
    expect(f.state.selectionRect).toBeNull();
    // 起点已失效，继续移动不得恢复旧选区；重新按下即可开始新的拖拽。
    f.state.handlePointermove({...pointer, clientX: 200, clientY: 200});
    expect(f.state.selectionRect).toBeNull();
    f.state.handlePointerdown({...pointer, pointerId: 4, clientX: 10, clientY: 10});
    expect(f.state.selectionRect).toEqual({left: 10, top: 10, width: 0, height: 0});
  });

  it('截图完成后页面和卡片滚动保留结果，截图未完成时页面变化取消旧坐标', () => {
    const f = mountTranslator();
    f.state.activeRect = {left: 10, top: 20, width: 120, height: 90};
    f.state.phase = 'translated';
    const host = f.document.createElement('div');
    host.id = 'fluent-read-area-translator-container';
    f.document.body.append(host);
    const inside = f.document.createElement('div');
    host.append(inside);
    f.state.handleViewportChange({target: inside});
    expect(f.state.phase).toBe('translated');
    f.state.handleViewportChange({target: f.document.body});
    expect(f.state.phase).toBe('translated');
    expect(f.state.activeRect).not.toBeNull();
    f.state.phase = 'loading';
    f.state.capturePending = true;
    f.state.handleViewportChange({target: f.document.body});
    expect(f.state.phase).toBe('idle');
    expect(f.state.activeRect).toBeNull();
  });

  it('选区开始后缩小窗口，后续结果按新的视口宽度约束', () => {
    const f = mountTranslator();
    f.press();
    window.innerWidth = 390;
    window.innerHeight = 600;
    f.state.handleViewportChange({target: f.document.body});
    const layout = f.state.computePanelLayout({left: 800, top: 700, width: 120, height: 90});
    expect(layout.style.width).toBe('366px');
    expect(layout.style.left).toBe('12px');
    expect(layout.style.top).toBe('');
    expect(layout.style.bottom).toBe('12px');
    expect(layout.style.maxHeight).toBe('520px');
    expect(layout.placement).toBe('above');
    expect(f.state.phase).toBe('selecting');
  });

  it('下方空间不足时自动翻转至选区上方，满屏选区在视口内安全限高', () => {
    const f = mountTranslator();
    expect(f.state.panelLayout).toBeNull();
    f.state.activeRect = {left: 80, top: 40, width: 200, height: 80};
    expect(f.state.panelLayout).toEqual({
      placement: 'below',
      style: {left: '80px', top: '130px', bottom: '', width: '440px', maxHeight: '520px'},
    });

    f.state.activeRect = {left: 120, top: 560, width: 200, height: 100};
    expect(f.state.panelLayout).toEqual({
      placement: 'above',
      style: {left: '120px', top: '', bottom: '250px', width: '440px', maxHeight: '520px'},
    });

    f.state.activeRect = {left: 20, top: 20, width: 600, height: 740};
    expect(f.state.panelLayout).toEqual({
      placement: 'clamped',
      style: {left: '20px', top: '20px', bottom: '', width: '440px', maxHeight: '520px'},
    });
  });

  it('法语界面提示中的 Échap 正确拆分为独立键盘按键标签', async () => {
    const {parseHTML} = await import('linkedom');
    vi.resetModules();
    vi.doMock('@/src/ui/i18n', () => ({
      useUiI18n: () => ({
        translateLegacy: (text: string) => (
          text === '拖拽选择区域 · 松开鼠标翻译 · Esc 取消'
            ? 'Glisser pour sélectionner · Relâcher pour traduire · Échap pour annuler'
            : text
        ),
        t: (key: string) => key,
      }),
    }));
    const {createRenderer, markRaw, nextTick} = await import('vue');
    const {default: FrenchAreaTranslator} = await import('@/src/features/area-translation/ui/AreaTranslator.vue');
    const {window, document} = parseHTML('<html><body></body></html>');
    Object.defineProperty(document, 'visibilityState', {value: 'visible', configurable: true});
    const media = {matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn()};
    Object.assign(window, {innerWidth: 1000, innerHeight: 800, matchMedia: () => media});
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('Node', window.Node);
    vi.stubGlobal('HTMLElement', window.HTMLElement);
    const renderer = createRenderer<any, any>({
      createElement: (tag, namespace) => markRaw(namespace === 'svg' ? document.createElementNS('http://www.w3.org/2000/svg', tag) : document.createElement(tag)),
      createText: value => document.createTextNode(value),
      createComment: value => document.createComment(value),
      setText: (node, value) => {node.nodeValue = value;},
      setElementText: (node, value) => {node.textContent = value;},
      parentNode: node => node.parentNode,
      nextSibling: node => node.nextSibling,
      insert: (node, parent, anchor) => parent.insertBefore(node, anchor || null),
      remove: node => node.remove(),
      patchProp: (node, key, previous, value) => {
        if (key.startsWith('on')) {const event = key.slice(2).toLowerCase(); if (previous) node.removeEventListener(event, previous); if (value) node.addEventListener(event, value);}
        else if (key === 'style') Object.assign(node.style, value || {});
        else if (value == null || value === false && !key.startsWith('aria-')) node.removeAttribute(key);
        else node.setAttribute(key, String(value));
      },
    });
    const host = document.createElement('div');
    document.body.append(host);
    const app = renderer.createApp(FrenchAreaTranslator);
    app.directive('ui-i18n', {});
    app.mount(host);
    const vm = (app as any)._instance.exposed as {beginSelection(): boolean};
    try {
      expect(vm.beginSelection()).toBe(true);
      await nextTick();
      expect(host.querySelector('.fr-area-kbd')?.textContent).toBe('Échap');
      expect(host.querySelector('.fr-area-hint')?.textContent).toContain('Glisser pour sélectionner');
      expect(host.querySelector('.fr-area-hint')?.textContent).toContain('Échap pour annuler');
    } finally {
      app.unmount();
      host.remove();
      vi.doUnmock('@/src/ui/i18n');
    }
  });
});
