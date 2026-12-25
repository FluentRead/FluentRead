/**
 * @file tests/compactOriginalTooltip.test.ts
 * 文件职责：验证紧凑替换元素原文提示浮层的注册、延迟显示、top-layer 挂载、开放 Shadow DOM、自适应主题、定位钳制、隐藏时机、断连回收与零残留清理语义。
 * 主要内容：使用 linkedom 与假计时器覆盖 closed Shadow DOM 创建、宿主零改动、Popover API 与 dialog:modal 回退、开放 ShadowRoot 引用计数监听与 composedPath/跨影树包含判定、option/optgroup 忽略、summary/label 与扩展 ARIA 角色、自适应明暗主题解析、hover 与 :focus-visible 触发、视口边界翻转与钳制、多语言前缀、断连节点自动清理、所有退出事件、注销与完全清理。
 * 模块边界：仅验证 compactOriginalTooltip 模块自身行为，不接入全文翻译 runtime、翻译请求或真实浏览器渲染。
 */
import {parseHTML} from 'linkedom';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
const mockConfig = vi.hoisted(() => ({uiLanguage: 'zh-CN', theme: 'auto'}));
vi.mock('@/src/services/config/store', () => ({config: mockConfig}));

import {registerUiLanguageBundle} from '@/src/core/i18n';
import {UI_LANGUAGE_BUNDLES} from '@/src/core/i18n/bundles';
import {
  cleanupCompactOriginalTooltip,
  hideCompactOriginalTooltip,
  registerCompactOriginalTooltip,
  unregisterCompactOriginalTooltip,
} from '@/src/features/full-page-translation/content/compactOriginalTooltip';
import {config} from '@/src/services/config/store';

type RectLike = {top: number; left: number; right: number; bottom: number; width: number; height: number};

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({left, top, width, height}),
  } as DOMRect;
}

function setRect(el: Element, rect: RectLike | null): void {
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: rect ? () => makeRect(rect.left, rect.top, rect.width, rect.height) : undefined,
  });
}

function installDom(options?: {
  innerWidth?: number;
  innerHeight?: number;
  hasDefaultView?: boolean;
  getComputedStyle?: (el: Element) => {backgroundColor: string};
  matchMedia?: (query: string) => {matches: boolean};
}) {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  const doc = dom.document as Document;
  const winAdd = vi.fn();
  const winRemove = vi.fn();
  const win = {
    innerWidth: options?.innerWidth ?? 800,
    innerHeight: options?.innerHeight ?? 600,
    addEventListener: winAdd,
    removeEventListener: winRemove,
    getComputedStyle: options?.getComputedStyle,
    matchMedia: options?.matchMedia,
  } as unknown as Window & typeof globalThis;

  Object.defineProperty(doc, 'defaultView', {
    configurable: true,
    value: options?.hasDefaultView === false ? null : win,
  });
  Object.defineProperty(doc, 'hidden', {configurable: true, writable: true, value: false});

  const capturedShadows: ShadowRoot[] = [];
  let tooltipRect: RectLike = {left: 0, top: 0, right: 120, bottom: 28, width: 120, height: 28};
  const origAttachShadow = dom.HTMLElement.prototype.attachShadow;
  Object.defineProperty(dom.HTMLElement.prototype, 'attachShadow', {
    configurable: true,
    value(this: HTMLElement, init: ShadowRootInit) {
      const root = origAttachShadow.call(this, init);
      capturedShadows.push(root);
      const origAppend = root.appendChild.bind(root);
      root.appendChild = ((node: Node) => {
        const result = origAppend(node);
        if ((node as Element).className === 'fr-original-tooltip') {
          setRect(node as Element, tooltipRect);
        }
        return result;
      }) as typeof root.appendChild;
      return root;
    },
  });

  const docAdd = vi.spyOn(doc, 'addEventListener');
  const docRemove = vi.spyOn(doc, 'removeEventListener');

  Object.assign(globalThis, {document: doc, window: win, Node: dom.Node});

  return {
    dom,
    doc,
    win,
    capturedShadows,
    docAdd,
    docRemove,
    winAdd,
    winRemove,
    setTooltipRect(rect: RectLike) {
      tooltipRect = rect;
    },
  };
}

function dispatch(
  target: EventTarget,
  type: string,
  init?: {
    composedPath?: () => EventTarget[];
    relatedTarget?: EventTarget | null;
    key?: string;
    targetOverride?: EventTarget | null;
  },
): Event {
  return {
    type,
    target: init?.targetOverride !== undefined ? init.targetOverride : target,
    relatedTarget: init?.relatedTarget ?? null,
    key: init?.key,
    composedPath: init?.composedPath,
  } as unknown as Event;
}

function getListener(spy: {mock: {calls: unknown[][]}}, eventName: string): EventListener {
  const call = [...spy.mock.calls].reverse().find(args => args[0] === eventName);
  if (!call) {
    throw new Error(`Missing listener for ${eventName}`);
  }
  return call[1] as EventListener;
}

describe('compactOriginalTooltip', () => {
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;
  const originalNode = globalThis.Node;
  const originalUiLanguage = config.uiLanguage;
  const originalTheme = config.theme;

  beforeEach(() => {
    vi.useFakeTimers();
    config.uiLanguage = 'zh-CN';
    config.theme = 'auto';
  });

  afterEach(() => {
    cleanupCompactOriginalTooltip();
    vi.useRealTimers();
    config.uiLanguage = originalUiLanguage;
    config.theme = originalTheme;
    Object.assign(globalThis, {document: originalDocument, window: originalWindow, Node: originalNode});
  });

  it('ignores option and optgroup elements and avoids attaching listeners', () => {
    const {doc, docAdd, winAdd} = installDom();
    const select = doc.createElement('select');
    const optgroup = doc.createElement('optgroup');
    const option = doc.createElement('option');
    optgroup.appendChild(option);
    select.appendChild(optgroup);
    doc.body.appendChild(select);

    registerCompactOriginalTooltip(option, () => 'Option');
    registerCompactOriginalTooltip(optgroup, () => 'Group');

    expect(docAdd).not.toHaveBeenCalled();
    expect(winAdd).not.toHaveBeenCalled();
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();
  });

  it('shows closed shadow tooltip after hover delay without mutating host element', () => {
    const {doc, docAdd, capturedShadows} = installDom();
    const button = doc.createElement('button');
    button.textContent = '星标';
    setRect(button, {left: 100, top: 200, right: 160, bottom: 230, width: 60, height: 30});
    doc.body.appendChild(button);
    const beforeHtml = button.outerHTML;

    registerCompactOriginalTooltip(button, () => '<b>Star</b>  ');

    // No host mutations and zero idle DOM.
    expect(button.outerHTML).toBe(beforeHtml);
    expect(button.getAttribute('title')).toBeNull();
    expect(button.getAttribute('aria-label')).toBeNull();
    expect(button.getAttribute('style')).toBeNull();
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();

    const onPointerOver = getListener(docAdd, 'pointerover');
    onPointerOver(dispatch(button, 'pointerover', {composedPath: () => [button, doc.body]}));

    vi.advanceTimersByTime(259);
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();

    vi.advanceTimersByTime(1);
    const host = doc.getElementById('fluent-read-original-tooltip-container') as HTMLElement;
    expect(host).not.toBeNull();
    expect(host.getAttribute('data-fluent-read-ui')).toBe('true');
    expect(host.getAttribute('data-fr-translation-owned')).toBe('true');
    expect(host.getAttribute('role')).toBe('tooltip');
    expect(host.getAttribute('translate')).toBe('no');
    expect(host.shadowRoot).toBeNull();
    expect(host.style.left).toBe('100px');
    expect(host.style.top).toBe('164px'); // 200 - 28 - 8
    expect(host.style.visibility).toBe('');

    const shadow = capturedShadows[0]!;
    expect(shadow.querySelector('.fr-original-tooltip')?.getAttribute('data-fr-theme')).toBe('light');
    expect(shadow.querySelector('.fr-original-tooltip-label')?.textContent).toBe('原文');
    // Preserves exact original text and never interprets HTML.
    expect(shadow.querySelector('.fr-original-tooltip-text')?.textContent).toBe('<b>Star</b>  ');
    const styleText = shadow.querySelector('style')?.textContent ?? '';
    expect(styleText).toContain('inset:auto');
    expect(styleText).toContain('overflow:visible');
    expect(styleText).toContain('.fr-original-tooltip[data-fr-theme="dark"]');
    expect(styleText).not.toContain('prefers-color-scheme');
    expect(styleText).toContain('max-width:min(320px,calc(100vw - 16px))');
    expect(styleText).toContain('overflow-wrap:anywhere');
    expect(styleText).toContain('white-space:pre-wrap');

    // Still zero host mutations after showing.
    expect(button.outerHTML).toBe(beforeHtml);
    expect(button.children).toHaveLength(0);

    // Re-hovering active owner is a no-op and keeps tooltip visible.
    onPointerOver(dispatch(button, 'pointerover', {composedPath: () => [button]}));
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBe(host);
  });

  it('uses localized English prefix label and updates reader on repeated registration', () => {
    registerUiLanguageBundle('en-US', UI_LANGUAGE_BUNDLES['en-US']);
    config.uiLanguage = 'en-US';
    const {doc, docAdd, winAdd, capturedShadows} = installDom();
    const button = doc.createElement('button');
    setRect(button, {left: 50, top: 200, right: 120, bottom: 230, width: 70, height: 30});
    doc.body.appendChild(button);

    registerCompactOriginalTooltip(button, () => 'Watch');
    const addCount = docAdd.mock.calls.length;
    const winAddCount = winAdd.mock.calls.length;
    registerCompactOriginalTooltip(button, () => 'Watch repository');

    expect(docAdd.mock.calls.length).toBe(addCount);
    expect(winAdd.mock.calls.length).toBe(winAddCount);

    getListener(docAdd, 'pointerover')(dispatch(button, 'pointerover'));
    vi.advanceTimersByTime(260);

    const shadow = capturedShadows[0]!;
    expect(shadow.querySelector('.fr-original-tooltip-label')?.textContent).toBe('Original text');
    expect(shadow.querySelector('.fr-original-tooltip-text')?.textContent).toBe('Watch repository');
  });

  it('shows on keyboard focus-visible after 120ms and handles unsupported selector errors', () => {
    const {doc, docAdd, capturedShadows} = installDom();
    const button = doc.createElement('button');
    setRect(button, {left: 40, top: 200, right: 120, bottom: 230, width: 80, height: 30});
    doc.body.appendChild(button);
    registerCompactOriginalTooltip(button, () => 'Fork');

    const onFocusIn = getListener(docAdd, 'focusin');

    // Non-focus-visible does nothing.
    Object.defineProperty(button, 'matches', {configurable: true, value: () => false});
    onFocusIn(dispatch(button, 'focusin'));
    vi.advanceTimersByTime(200);
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();

    // Unsupported :focus-visible throwing SyntaxError is swallowed safely.
    Object.defineProperty(button, 'matches', {
      configurable: true,
      value: () => {
        throw new SyntaxError('invalid selector');
      },
    });
    onFocusIn(dispatch(button, 'focusin'));
    vi.advanceTimersByTime(200);
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();

    // Unregistered focus target is ignored.
    const other = doc.createElement('button');
    doc.body.appendChild(other);
    onFocusIn(dispatch(other, 'focusin'));
    vi.advanceTimersByTime(200);
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();

    // Non-element target falls back to checking owner.matches(':focus-visible').
    Object.defineProperty(button, 'matches', {
      configurable: true,
      value: (selector: string) => selector === ':focus-visible',
    });
    const textNode = doc.createTextNode('分叉');
    button.appendChild(textNode);
    onFocusIn(dispatch(button, 'focusin', {targetOverride: textNode, composedPath: () => [textNode, button]}));
    vi.advanceTimersByTime(119);
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();
    vi.advanceTimersByTime(1);
    expect(capturedShadows[0]?.querySelector('.fr-original-tooltip-text')?.textContent).toBe('Fork');
  });

  it('resolves child, shadow root, nested owners, empty composedPath, and detached anchor safely', () => {
    const {doc, docAdd, capturedShadows} = installDom();
    const outer = doc.createElement('div');
    const inner = doc.createElement('button');
    const icon = doc.createElement('span');
    inner.appendChild(icon);
    outer.appendChild(inner);
    setRect(outer, {left: 10, top: 200, right: 100, bottom: 230, width: 90, height: 30});
    setRect(inner, {left: 20, top: 200, right: 80, bottom: 230, width: 60, height: 30});
    doc.body.appendChild(outer);

    registerCompactOriginalTooltip(outer, () => 'Outer');
    registerCompactOriginalTooltip(inner, () => 'Inner');

    const onPointerOver = getListener(docAdd, 'pointerover');

    // Empty composedPath and unregistered element are ignored.
    onPointerOver(dispatch(doc.body, 'pointerover', {composedPath: () => []}));
    onPointerOver(dispatch(doc.body, 'pointerover', {composedPath: () => [doc.body]}));
    vi.advanceTimersByTime(300);
    expect(capturedShadows).toHaveLength(0);

    // Detached <a> has a string `.host` property and must not throw or match.
    const detachedAnchor = doc.createElement('a');
    detachedAnchor.setAttribute('href', 'https://github.com/FluentRead');
    onPointerOver(dispatch(detachedAnchor, 'pointerover'));
    vi.advanceTimersByTime(300);
    expect(capturedShadows).toHaveLength(0);

    // Fallback without composedPath walks from child icon to innermost registered owner.
    onPointerOver(dispatch(icon, 'pointerover'));
    vi.advanceTimersByTime(260);
    expect(capturedShadows[0]?.querySelector('.fr-original-tooltip-text')?.textContent).toBe('Inner');

    // Transition directly to outer without pointerout replaces active tooltip.
    onPointerOver(dispatch(outer, 'pointerover', {composedPath: () => [outer, doc.body]}));
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();
    vi.advanceTimersByTime(260);
    expect(capturedShadows[1]?.querySelector('.fr-original-tooltip-text')?.textContent).toBe('Outer');

    // ShadowRoot traversal resolves registered host when composedPath lacks the host.
    const hostBtn = doc.createElement('div');
    const shadowInner = doc.createElement('span');
    setRect(hostBtn, {left: 150, top: 200, right: 210, bottom: 230, width: 60, height: 30});
    doc.body.appendChild(hostBtn);
    registerCompactOriginalTooltip(hostBtn, () => 'Shadow Host');
    const fakeShadowRoot = {
      nodeType: 11,
      host: hostBtn,
      parentElement: null,
      parentNode: null,
    } as unknown as ShadowRoot;
    const fakeChild = {
      nodeType: 1,
      parentElement: null,
      parentNode: fakeShadowRoot,
    } as unknown as Node;
    onPointerOver(dispatch(fakeChild, 'pointerover', {composedPath: () => [fakeChild]}));
    vi.advanceTimersByTime(260);
    expect(capturedShadows[2]?.querySelector('.fr-original-tooltip-text')?.textContent).toBe('Shadow Host');
    expect(shadowInner.parentElement).toBeNull();
  });

  it('skips display for empty, whitespace, null, disconnected, zero-rect, missing-rect, or missing-container targets', () => {
    const {doc, docAdd, capturedShadows} = installDom();

    const emptyBtn = doc.createElement('button');
    const spaceBtn = doc.createElement('button');
    const nullBtn = doc.createElement('button');
    const zeroBtn = doc.createElement('button');
    const noRectBtn = doc.createElement('button');
    const detachedBtn = doc.createElement('button');

    for (const el of [emptyBtn, spaceBtn, nullBtn, zeroBtn, noRectBtn, detachedBtn]) {
      setRect(el, {left: 50, top: 200, right: 100, bottom: 230, width: 50, height: 30});
      doc.body.appendChild(el);
    }
    setRect(zeroBtn, {left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0});
    setRect(noRectBtn, null);

    registerCompactOriginalTooltip(emptyBtn, () => '');
    registerCompactOriginalTooltip(spaceBtn, () => '   \n\t  ');
    registerCompactOriginalTooltip(nullBtn, () => null);
    registerCompactOriginalTooltip(zeroBtn, () => 'Zero');
    registerCompactOriginalTooltip(noRectBtn, () => 'NoRect');
    registerCompactOriginalTooltip(detachedBtn, () => 'Detached');

    const onPointerOver = getListener(docAdd, 'pointerover');

    for (const el of [emptyBtn, spaceBtn, nullBtn, zeroBtn, noRectBtn]) {
      onPointerOver(dispatch(el, 'pointerover'));
      vi.advanceTimersByTime(260);
    }

    onPointerOver(dispatch(detachedBtn, 'pointerover'));
    detachedBtn.remove();
    vi.advanceTimersByTime(260);

    expect(capturedShadows).toHaveLength(0);

    // Missing both body and documentElement skips cleanly.
    const noContainerBtn = doc.createElement('button');
    setRect(noContainerBtn, {left: 50, top: 200, right: 100, bottom: 230, width: 50, height: 30});
    doc.body.appendChild(noContainerBtn);
    registerCompactOriginalTooltip(noContainerBtn, () => 'NoContainer');
    onPointerOver(dispatch(noContainerBtn, 'pointerover'));
    const origBody = doc.body;
    const origDocEl = doc.documentElement;
    Object.defineProperty(doc, 'body', {configurable: true, value: null});
    Object.defineProperty(doc, 'documentElement', {configurable: true, value: null});
    vi.advanceTimersByTime(260);
    Object.defineProperty(doc, 'body', {configurable: true, value: origBody});
    Object.defineProperty(doc, 'documentElement', {configurable: true, value: origDocEl});
    expect(capturedShadows).toHaveLength(0);
  });

  it('positions above, flips below, clamps horizontally/vertically, and falls back to documentElement', () => {
    const {doc, docAdd, win, setTooltipRect} = installDom({innerWidth: 300, innerHeight: 120, hasDefaultView: false});
    setTooltipRect({left: 0, top: 0, right: 120, bottom: 28, width: 120, height: 28});

    const btn = doc.createElement('button');
    doc.body.appendChild(btn);
    registerCompactOriginalTooltip(btn, () => 'Action');
    const onPointerOver = getListener(docAdd, 'pointerover');

    // Flip below when top space < 8px.
    setRect(btn, {left: -10, top: 10, right: 50, bottom: 38, width: 60, height: 28});
    onPointerOver(dispatch(btn, 'pointerover'));
    vi.advanceTimersByTime(260);
    let host = doc.getElementById('fluent-read-original-tooltip-container') as HTMLElement;
    expect(host.style.left).toBe('8px');
    expect(host.style.top).toBe('46px'); // 38 + 8

    // Clamp right edge and clamp vertical bottom when viewport is too short.
    hideCompactOriginalTooltip();
    setRect(btn, {left: 260, top: 10, right: 300, bottom: 100, width: 40, height: 90});
    onPointerOver(dispatch(btn, 'pointerover'));
    vi.advanceTimersByTime(260);
    host = doc.getElementById('fluent-read-original-tooltip-container') as HTMLElement;
    expect(host.style.left).toBe('172px'); // 300 - 120 - 8
    expect(host.style.top).toBe('84px'); // 120 - 28 - 8

    // Zero viewport size falls back to clientWidth/clientHeight, and if still 0 uses unclamped belowTop.
    hideCompactOriginalTooltip();
    Object.defineProperty(win, 'innerWidth', {configurable: true, value: 0});
    Object.defineProperty(win, 'innerHeight', {configurable: true, value: 0});
    Object.defineProperty(doc.documentElement, 'clientWidth', {configurable: true, value: 0});
    Object.defineProperty(doc.documentElement, 'clientHeight', {configurable: true, value: 0});
    setRect(btn, {left: 20, top: 10, right: 80, bottom: 38, width: 60, height: 28});
    const origBody = doc.body;
    Object.defineProperty(doc, 'body', {configurable: true, value: null});
    onPointerOver(dispatch(btn, 'pointerover'));
    vi.advanceTimersByTime(260);
    host = doc.getElementById('fluent-read-original-tooltip-container') as HTMLElement;
    expect(host.parentNode).toBe(doc.documentElement);
    expect(host.style.left).toBe('8px');
    expect(host.style.top).toBe('46px');
    Object.defineProperty(doc, 'body', {configurable: true, value: origBody});
  });

  it('hides on pointerout, pointerdown, click, focusout, Escape, scroll, resize, visibilitychange, and pagehide', () => {
    const {doc, docAdd, winAdd} = installDom();
    const button = doc.createElement('button');
    const child = doc.createElement('span');
    button.appendChild(child);
    setRect(button, {left: 80, top: 200, right: 160, bottom: 230, width: 80, height: 30});
    doc.body.appendChild(button);
    registerCompactOriginalTooltip(button, () => 'Code');

    const onPointerOver = getListener(docAdd, 'pointerover');
    const onPointerOut = getListener(docAdd, 'pointerout');
    const onPointerDown = getListener(docAdd, 'pointerdown');
    const onClick = getListener(docAdd, 'click');
    const onFocusOut = getListener(docAdd, 'focusout');
    const onKeyDown = getListener(docAdd, 'keydown');
    const onScroll = getListener(docAdd, 'scroll');
    const onVisibility = getListener(docAdd, 'visibilitychange');
    const onResize = getListener(winAdd, 'resize');
    const onPageHide = getListener(winAdd, 'pagehide');

    const show = () => {
      onPointerOver(dispatch(button, 'pointerover'));
      vi.advanceTimersByTime(260);
      expect(doc.getElementById('fluent-read-original-tooltip-container')).not.toBeNull();
    };

    // Leaving into child keeps tooltip visible; leaving unregistered target does nothing.
    show();
    onPointerOut(dispatch(doc.body, 'pointerout'));
    onPointerOut(dispatch(button, 'pointerout', {relatedTarget: child}));
    expect(doc.getElementById('fluent-read-original-tooltip-container')).not.toBeNull();

    // Leaving to outside hides tooltip.
    onPointerOut(dispatch(button, 'pointerout', {relatedTarget: doc.body}));
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();

    // Ignoring pointerout on a non-active registered owner.
    const idleBtn = doc.createElement('button');
    doc.body.appendChild(idleBtn);
    registerCompactOriginalTooltip(idleBtn, () => 'Idle');
    show();
    onPointerOut(dispatch(idleBtn, 'pointerout'));
    expect(doc.getElementById('fluent-read-original-tooltip-container')).not.toBeNull();

    // pointerdown, click, focusout, Escape, scroll, resize, visibilitychange (only when hidden), pagehide.
    onPointerDown(dispatch(doc, 'pointerdown'));
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();

    show();
    onClick(dispatch(doc, 'click'));
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();

    show();
    onFocusOut(dispatch(button, 'focusout'));
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();

    show();
    onKeyDown(dispatch(doc, 'keydown', {key: 'Enter'}));
    expect(doc.getElementById('fluent-read-original-tooltip-container')).not.toBeNull();
    onKeyDown(dispatch(doc, 'keydown', {key: 'Escape'}));
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();

    show();
    onScroll(dispatch(doc, 'scroll'));
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();

    show();
    onResize(dispatch(doc, 'resize'));
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();

    show();
    Object.defineProperty(doc, 'hidden', {configurable: true, value: false});
    onVisibility(dispatch(doc, 'visibilitychange'));
    expect(doc.getElementById('fluent-read-original-tooltip-container')).not.toBeNull();
    Object.defineProperty(doc, 'hidden', {configurable: true, value: true});
    onVisibility(dispatch(doc, 'visibilitychange'));
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();

    show();
    onPageHide(dispatch(doc, 'pagehide'));
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();

    // Pending timer also cancels on leave.
    onPointerOver(dispatch(button, 'pointerover'));
    onPointerOut(dispatch(button, 'pointerout'));
    vi.advanceTimersByTime(300);
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();
  });

  it('unregisters active or pending owner, tears down all listeners at zero entries, and cleans up idempotently', () => {
    const {doc, docAdd, docRemove, winAdd, winRemove} = installDom();
    const btnA = doc.createElement('button');
    const btnB = doc.createElement('button');
    setRect(btnA, {left: 80, top: 200, right: 160, bottom: 230, width: 80, height: 30});
    setRect(btnB, {left: 180, top: 200, right: 260, bottom: 230, width: 80, height: 30});
    doc.body.appendChild(btnA);
    doc.body.appendChild(btnB);

    // Unregistering unknown element is a no-op.
    unregisterCompactOriginalTooltip(btnA);
    expect(docAdd).not.toHaveBeenCalled();

    registerCompactOriginalTooltip(btnA, () => 'Alpha');
    registerCompactOriginalTooltip(btnB, () => 'Beta');

    const onPointerOver = getListener(docAdd, 'pointerover');
    onPointerOver(dispatch(btnA, 'pointerover'));
    vi.advanceTimersByTime(260);
    expect(doc.getElementById('fluent-read-original-tooltip-container')).not.toBeNull();

    // Hiding or unregistering a different owner keeps btnA visible and listeners attached.
    hideCompactOriginalTooltip(btnB);
    expect(doc.getElementById('fluent-read-original-tooltip-container')).not.toBeNull();
    unregisterCompactOriginalTooltip(btnB);
    expect(doc.getElementById('fluent-read-original-tooltip-container')).not.toBeNull();
    expect(docRemove).not.toHaveBeenCalled();

    // Unregistering active owner hides immediately and removes all listeners once empty.
    unregisterCompactOriginalTooltip(btnA);
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();
    expect(docAdd).toHaveBeenCalledTimes(9);
    expect(docRemove).toHaveBeenCalledTimes(9);
    expect(winAdd).toHaveBeenCalledTimes(2);
    expect(winRemove).toHaveBeenCalledTimes(2);
    const scrollRemove = docRemove.mock.calls.find(args => args[0] === 'scroll');
    expect(scrollRemove?.[2]).toBe(true);

    // Calling cleanup when already empty is safe and does not call removeEventListener again.
    cleanupCompactOriginalTooltip();
    expect(docRemove).toHaveBeenCalledTimes(9);
    expect(winRemove).toHaveBeenCalledTimes(2);

    // Unregistering a pending owner cancels the timer before display.
    registerCompactOriginalTooltip(btnA, () => 'Alpha');
    const onPointerOver2 = getListener(docAdd, 'pointerover');
    onPointerOver2(dispatch(btnA, 'pointerover'));
    unregisterCompactOriginalTooltip(btnA);
    vi.advanceTimersByTime(300);
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();
  });

  it('handles environments without window fallback gracefully', () => {
    const {doc, docAdd, winAdd, docRemove} = installDom({hasDefaultView: false});
    Object.assign(globalThis, {window: undefined});
    const btn = doc.createElement('button');
    setRect(btn, {left: 80, top: 200, right: 160, bottom: 230, width: 80, height: 30});
    doc.body.appendChild(btn);

    registerCompactOriginalTooltip(btn, () => 'NoWindow');
    expect(winAdd).not.toHaveBeenCalled();
    getListener(docAdd, 'pointerover')(dispatch(btn, 'pointerover'));
    vi.advanceTimersByTime(260);
    expect(doc.getElementById('fluent-read-original-tooltip-container')).not.toBeNull();

    cleanupCompactOriginalTooltip();
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();
    expect(docRemove.mock.calls.length).toBe(docAdd.mock.calls.length);
  });

  it('resolves unique registered descendant inside interactive controls for focus and sibling hover', () => {
    const {doc, docAdd, capturedShadows} = installDom();

    // <a class="prc-Button-ButtonBase"><svg/><span>Fork</span><span>2</span></a>
    const linkBtn = doc.createElement('a');
    linkBtn.className = 'prc-Button-ButtonBase';
    const svg = doc.createElement('svg');
    const forkLabel = doc.createElement('span');
    forkLabel.textContent = '分叉';
    const counter = doc.createElement('span');
    counter.textContent = '2';
    linkBtn.appendChild(svg);
    linkBtn.appendChild(forkLabel);
    linkBtn.appendChild(counter);
    setRect(forkLabel, {left: 120, top: 200, right: 160, bottom: 224, width: 40, height: 24});
    doc.body.appendChild(linkBtn);
    Object.defineProperty(linkBtn, 'matches', {
      configurable: true,
      value: (selector: string) => selector === ':focus-visible',
    });

    registerCompactOriginalTooltip(forkLabel, () => 'Fork');

    const onFocusIn = getListener(docAdd, 'focusin');
    const onFocusOut = getListener(docAdd, 'focusout');
    const onPointerOver = getListener(docAdd, 'pointerover');
    const onPointerOut = getListener(docAdd, 'pointerout');

    // Tab :focus-visible on parent <a> resolves unique registered descendant <span>Fork</span>.
    onFocusIn(dispatch(linkBtn, 'focusin', {composedPath: () => [linkBtn, doc.body]}));
    vi.advanceTimersByTime(120);
    const focusHost = doc.getElementById('fluent-read-original-tooltip-container');
    expect(focusHost).not.toBeNull();
    expect(capturedShadows[0]?.querySelector('.fr-original-tooltip-label')?.textContent).toBe('原文');
    expect(capturedShadows[0]?.querySelector('.fr-original-tooltip-text')?.textContent).toBe('Fork');
    expect(focusHost?.style.left).toBe('120px');

    // Moving focus out to body hides tooltip.
    onFocusOut(dispatch(linkBtn, 'focusout', {relatedTarget: doc.body, composedPath: () => [linkBtn, doc.body]}));
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();

    // Hovering sibling <svg> shows tooltip; transitioning between <svg> and <span>Fork</span> does not flicker.
    onPointerOver(dispatch(svg, 'pointerover', {composedPath: () => [svg, linkBtn, doc.body]}));
    vi.advanceTimersByTime(260);
    expect(doc.getElementById('fluent-read-original-tooltip-container')).not.toBeNull();
    onPointerOut(dispatch(svg, 'pointerout', {relatedTarget: forkLabel, composedPath: () => [svg, linkBtn, doc.body]}));
    expect(doc.getElementById('fluent-read-original-tooltip-container')).not.toBeNull();
    onPointerOut(dispatch(forkLabel, 'pointerout', {relatedTarget: svg, composedPath: () => [forkLabel, linkBtn, doc.body]}));
    expect(doc.getElementById('fluent-read-original-tooltip-container')).not.toBeNull();
    onPointerOut(dispatch(svg, 'pointerout', {relatedTarget: doc.body, composedPath: () => [svg, linkBtn, doc.body]}));
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();

    // Interactive container with role="button" and 0 registered descendants returns null safely.
    const emptyRoleBtn = doc.createElement('div');
    emptyRoleBtn.setAttribute('role', 'button');
    doc.body.appendChild(emptyRoleBtn);
    onPointerOver(dispatch(emptyRoleBtn, 'pointerover'));
    vi.advanceTimersByTime(260);
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();

    // Interactive container with 2 registered descendants is ambiguous -> returns null.
    const multiBtn = doc.createElement('button');
    const first = doc.createElement('span');
    const second = doc.createElement('span');
    multiBtn.appendChild(first);
    multiBtn.appendChild(second);
    setRect(first, {left: 10, top: 200, right: 50, bottom: 224, width: 40, height: 24});
    setRect(second, {left: 60, top: 200, right: 100, bottom: 224, width: 40, height: 24});
    doc.body.appendChild(multiBtn);
    registerCompactOriginalTooltip(first, () => 'First');
    registerCompactOriginalTooltip(second, () => 'Second');
    onPointerOver(dispatch(multiBtn, 'pointerover', {composedPath: () => [multiBtn, doc.body]}));
    vi.advanceTimersByTime(260);
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();

    // Non-interactive <div> with 1 registered descendant does NOT trigger fallback.
    const plainDiv = doc.createElement('div');
    const plainChild = doc.createElement('span');
    plainDiv.appendChild(plainChild);
    setRect(plainChild, {left: 10, top: 200, right: 50, bottom: 224, width: 40, height: 24});
    doc.body.appendChild(plainDiv);
    registerCompactOriginalTooltip(plainChild, () => 'Plain');
    onPointerOver(dispatch(plainDiv, 'pointerover', {composedPath: () => [plainDiv, doc.body]}));
    vi.advanceTimersByTime(260);
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();

    // role="tab" container resolves a single registered descendant, while >4-level depth stops.
    const roleTab = doc.createElement('div');
    roleTab.setAttribute('role', 'tab');
    const deep = [0, 1, 2, 3, 4, 5].map(() => doc.createElement('span'));
    roleTab.appendChild(deep[0]!);
    for (let i = 0; i < deep.length - 1; i += 1) {
      deep[i]!.appendChild(deep[i + 1]!);
    }
    const tabLabel = doc.createElement('span');
    roleTab.appendChild(tabLabel);
    setRect(tabLabel, {left: 200, top: 200, right: 250, bottom: 224, width: 50, height: 24});
    doc.body.appendChild(roleTab);
    registerCompactOriginalTooltip(tabLabel, () => 'Issues');

    onPointerOver(dispatch(deep[5]!, 'pointerover', {composedPath: () => [deep[5]!]}));
    vi.advanceTimersByTime(260);
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();

    onPointerOver(dispatch(deep[2]!, 'pointerover', {composedPath: () => [deep[2]!]}));
    vi.advanceTimersByTime(260);
    expect(capturedShadows[2]?.querySelector('.fr-original-tooltip-text')?.textContent).toBe('Issues');

    // Non-Element targets (e.g. document) terminate cleanly without matching.
    onPointerOver(dispatch(doc, 'pointerover', {composedPath: () => [doc]}));
    vi.advanceTimersByTime(260);
    expect(capturedShadows).toHaveLength(3);
  });

  it('promotes tooltip via Popover API and falls back to open dialog:modal or body when unavailable or throwing', () => {
    const {dom, doc, docAdd} = installDom();
    const showPopover = vi.fn();
    const hidePopover = vi.fn();

    const dialog = doc.createElement('dialog') as HTMLDialogElement;
    Object.defineProperty(dialog, 'open', {configurable: true, writable: true, value: true});
    Object.defineProperty(dialog, 'matches', {
      configurable: true,
      value: (selector: string) => selector === ':modal',
    });
    const modalBtn = doc.createElement('button');
    setRect(modalBtn, {left: 80, top: 200, right: 160, bottom: 230, width: 80, height: 30});
    dialog.appendChild(modalBtn);
    doc.body.appendChild(dialog);

    const bodyBtn = doc.createElement('button');
    setRect(bodyBtn, {left: 180, top: 200, right: 260, bottom: 230, width: 80, height: 30});
    doc.body.appendChild(bodyBtn);

    registerCompactOriginalTooltip(modalBtn, () => 'Save changes');
    registerCompactOriginalTooltip(bodyBtn, () => 'Cancel');
    const onPointerOver = getListener(docAdd, 'pointerover');

    // 1. Popover API supported & succeeds: mounts on body with popover="manual" and calls showPopover/hidePopover.
    Object.defineProperty(dom.HTMLElement.prototype, 'showPopover', {configurable: true, value: showPopover});
    Object.defineProperty(dom.HTMLElement.prototype, 'hidePopover', {configurable: true, value: hidePopover});

    onPointerOver(dispatch(modalBtn, 'pointerover'));
    vi.advanceTimersByTime(260);
    let host = doc.getElementById('fluent-read-original-tooltip-container') as HTMLElement;
    expect(host.parentNode).toBe(doc.body);
    expect(host.getAttribute('popover')).toBe('manual');
    expect(showPopover).toHaveBeenCalledTimes(1);

    hideCompactOriginalTooltip();
    expect(hidePopover).toHaveBeenCalledTimes(1);
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();

    // 2. showPopover throws inside dialog:modal -> removes popover attribute & moves into dialog; hidePopover throw ignored.
    showPopover.mockImplementation(() => {
      throw new Error('NotSupportedError');
    });
    hidePopover.mockImplementation(() => {
      throw new Error('InvalidStateError');
    });

    onPointerOver(dispatch(modalBtn, 'pointerover'));
    vi.advanceTimersByTime(260);
    host = doc.getElementById('fluent-read-original-tooltip-container') as HTMLElement;
    expect(host.parentNode).toBe(dialog);
    expect(host.getAttribute('popover')).toBeNull();

    hideCompactOriginalTooltip();
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();

    // 3. showPopover throws outside dialog -> removes popover attribute & stays mounted on body.
    onPointerOver(dispatch(bodyBtn, 'pointerover'));
    vi.advanceTimersByTime(260);
    host = doc.getElementById('fluent-read-original-tooltip-container') as HTMLElement;
    expect(host.parentNode).toBe(doc.body);
    expect(host.getAttribute('popover')).toBeNull();
    hideCompactOriginalTooltip();

    // 4. Popover API absent: mounts inside open dialog:modal (even across ShadowRoot) and ignores non-modal/closed/throwing dialogs.
    Object.defineProperty(dom.HTMLElement.prototype, 'showPopover', {configurable: true, value: undefined});
    Object.defineProperty(dom.HTMLElement.prototype, 'hidePopover', {configurable: true, value: undefined});

    const shadowHostInDialog = doc.createElement('div');
    dialog.appendChild(shadowHostInDialog);
    const openShadow = shadowHostInDialog.attachShadow({mode: 'open'});
    const shadowBtn = doc.createElement('button');
    setRect(shadowBtn, {left: 90, top: 200, right: 170, bottom: 230, width: 80, height: 30});
    openShadow.appendChild(shadowBtn);
    Object.defineProperty(shadowBtn, 'isConnected', {configurable: true, value: true});
    Object.defineProperty(shadowBtn, 'parentNode', {configurable: true, value: openShadow});
    Object.defineProperty(shadowBtn, 'parentElement', {configurable: true, value: null});
    Object.defineProperty(openShadow, 'host', {configurable: true, value: shadowHostInDialog});
    registerCompactOriginalTooltip(shadowBtn, () => 'Shadow in Dialog');

    onPointerOver(dispatch(shadowBtn, 'pointerover', {composedPath: () => [shadowBtn, openShadow, shadowHostInDialog, dialog]}));
    vi.advanceTimersByTime(260);
    host = doc.getElementById('fluent-read-original-tooltip-container') as HTMLElement;
    expect(host.parentNode).toBe(dialog);
    hideCompactOriginalTooltip();

    // Dialog matches(':modal') throwing SyntaxError falls back to body.
    Object.defineProperty(dialog, 'matches', {
      configurable: true,
      value: () => {
        throw new SyntaxError('unsupported :modal');
      },
    });
    onPointerOver(dispatch(modalBtn, 'pointerover'));
    vi.advanceTimersByTime(260);
    host = doc.getElementById('fluent-read-original-tooltip-container') as HTMLElement;
    expect(host.parentNode).toBe(doc.body);
    hideCompactOriginalTooltip();

    // Non-open dialog falls back to body.
    Object.defineProperty(dialog, 'open', {configurable: true, value: false});
    onPointerOver(dispatch(modalBtn, 'pointerover'));
    vi.advanceTimersByTime(260);
    host = doc.getElementById('fluent-read-original-tooltip-container') as HTMLElement;
    expect(host.parentNode).toBe(doc.body);
    hideCompactOriginalTooltip();
  });

  it('tracks open ShadowRoot listeners with refcounting, composedPath focus-visible, and composed descendant matching', () => {
    const {doc, docAdd, capturedShadows} = installDom();
    const shadowHost = doc.createElement('button');
    doc.body.appendChild(shadowHost);

    const shadowAdd = vi.fn();
    const shadowRemove = vi.fn();
    const openShadow = {
      nodeType: 11,
      host: shadowHost,
      parentElement: null,
      parentNode: null,
      addEventListener: shadowAdd,
      removeEventListener: shadowRemove,
    } as unknown as ShadowRoot;

    const spanA = doc.createElement('span');
    const spanB = doc.createElement('span');
    const innerIcon = doc.createElement('svg');
    setRect(spanA, {left: 100, top: 200, right: 160, bottom: 224, width: 60, height: 24});
    setRect(spanB, {left: 180, top: 200, right: 240, bottom: 224, width: 60, height: 24});
    for (const node of [spanA, spanB, innerIcon]) {
      Object.defineProperty(node, 'isConnected', {configurable: true, value: true});
      Object.defineProperty(node, 'parentElement', {configurable: true, value: null});
      Object.defineProperty(node, 'parentNode', {configurable: true, value: openShadow});
      Object.defineProperty(node, 'getRootNode', {configurable: true, value: () => openShadow});
    }

    // 1st owner attaches 4 listeners; re-registering same owner does not double-count; 2nd owner shares listeners.
    registerCompactOriginalTooltip(spanA, () => 'Shadow Alpha');
    expect(shadowAdd).toHaveBeenCalledTimes(4);
    registerCompactOriginalTooltip(spanA, () => 'Shadow Alpha v2');
    expect(shadowAdd).toHaveBeenCalledTimes(4);
    registerCompactOriginalTooltip(spanB, () => 'Shadow Beta');
    expect(shadowAdd).toHaveBeenCalledTimes(4);

    // Internal ShadowRoot pointerover/pointerout transitions (never reaching document) work cleanly.
    const onShadowOver = getListener(shadowAdd, 'pointerover');
    const onShadowOut = getListener(shadowAdd, 'pointerout');
    const onShadowFocusIn = getListener(shadowAdd, 'focusin');

    onShadowOver(dispatch(spanA, 'pointerover', {composedPath: () => [spanA, openShadow, shadowHost]}));
    vi.advanceTimersByTime(260);
    expect(capturedShadows[0]?.querySelector('.fr-original-tooltip-text')?.textContent).toBe('Shadow Alpha v2');

    onShadowOut(dispatch(spanA, 'pointerout', {
      relatedTarget: spanB,
      composedPath: () => [spanA, openShadow, shadowHost],
    }));
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();

    // focusin inside open ShadowRoot uses composedPath()[0] for :focus-visible even when retargeted event.target fails.
    Object.defineProperty(shadowHost, 'matches', {configurable: true, value: () => false});
    Object.defineProperty(spanA, 'matches', {
      configurable: true,
      value: (selector: string) => selector === ':focus-visible',
    });
    onShadowFocusIn(dispatch(shadowHost, 'focusin', {
      targetOverride: shadowHost,
      composedPath: () => [spanA, openShadow, shadowHost],
    }));
    vi.advanceTimersByTime(120);
    expect(capturedShadows[1]?.querySelector('.fr-original-tooltip-text')?.textContent).toBe('Shadow Alpha v2');
    hideCompactOriginalTooltip();

    // Unregistering spanB decrements 2 -> 1 (listeners remain); composed descendant matching finds unique spanA inside shadowHost!
    unregisterCompactOriginalTooltip(spanB);
    expect(shadowRemove).not.toHaveBeenCalled();

    const onDocOver = getListener(docAdd, 'pointerover');
    onDocOver(dispatch(innerIcon, 'pointerover', {composedPath: () => [innerIcon, openShadow, shadowHost, doc.body]}));
    vi.advanceTimersByTime(260);
    expect(capturedShadows[2]?.querySelector('.fr-original-tooltip-text')?.textContent).toBe('Shadow Alpha v2');
    hideCompactOriginalTooltip();

    // Re-registering spanA after moving it back to light DOM detaches ShadowRoot listeners (1 -> 0).
    Object.defineProperty(spanA, 'getRootNode', {configurable: true, value: () => doc});
    registerCompactOriginalTooltip(spanA, () => 'Light Alpha');
    expect(shadowRemove).toHaveBeenCalledTimes(4);

    // Moving spanA into a new ShadowRoot and calling cleanupCompactOriginalTooltip detaches all ShadowRoot listeners.
    const shadowAdd2 = vi.fn();
    const shadowRemove2 = vi.fn();
    const openShadow2 = {
      nodeType: 11,
      host: shadowHost,
      parentElement: null,
      parentNode: null,
      addEventListener: shadowAdd2,
      removeEventListener: shadowRemove2,
    } as unknown as ShadowRoot;
    Object.defineProperty(spanA, 'getRootNode', {configurable: true, value: () => openShadow2});
    registerCompactOriginalTooltip(spanA, () => 'Shadow Two');
    expect(shadowAdd2).toHaveBeenCalledTimes(4);

    // Owner without getRootNode or inside a plain DocumentFragment (without `host`) does not attach shadow listeners.
    const noGetRoot = doc.createElement('button');
    doc.body.appendChild(noGetRoot);
    Object.defineProperty(noGetRoot, 'getRootNode', {configurable: true, value: undefined});
    registerCompactOriginalTooltip(noGetRoot, () => 'NoGetRoot');

    const fragOwner = doc.createElement('button');
    doc.body.appendChild(fragOwner);
    Object.defineProperty(fragOwner, 'getRootNode', {
      configurable: true,
      value: () => ({nodeType: 11}),
    });
    registerCompactOriginalTooltip(fragOwner, () => 'PlainFragment');

    cleanupCompactOriginalTooltip();
    expect(shadowRemove2).toHaveBeenCalledTimes(4);
  });

  it('supports summary, label, and extended ARIA interactive control roles for descendant resolution', () => {
    const {doc, docAdd, capturedShadows} = installDom();

    // <details><summary><svg/><span>Code</span></summary></details>
    const details = doc.createElement('details');
    const summary = doc.createElement('summary');
    const caret = doc.createElement('svg');
    const summaryLabel = doc.createElement('span');
    summary.appendChild(caret);
    summary.appendChild(summaryLabel);
    details.appendChild(summary);
    doc.body.appendChild(details);
    setRect(summaryLabel, {left: 40, top: 200, right: 90, bottom: 224, width: 50, height: 24});
    registerCompactOriginalTooltip(summaryLabel, () => 'Code');

    // <label><input type="checkbox"/><span>Remember me</span></label>
    const label = doc.createElement('label');
    const checkbox = doc.createElement('input');
    const labelText = doc.createElement('span');
    label.appendChild(checkbox);
    label.appendChild(labelText);
    doc.body.appendChild(label);
    setRect(labelText, {left: 120, top: 200, right: 200, bottom: 224, width: 80, height: 24});
    registerCompactOriginalTooltip(labelText, () => 'Remember me');

    const onPointerOver = getListener(docAdd, 'pointerover');
    onPointerOver(dispatch(caret, 'pointerover', {composedPath: () => [caret, summary, details, doc.body]}));
    vi.advanceTimersByTime(260);
    expect(capturedShadows[0]?.querySelector('.fr-original-tooltip-text')?.textContent).toBe('Code');
    hideCompactOriginalTooltip();

    onPointerOver(dispatch(checkbox, 'pointerover', {composedPath: () => [checkbox, label, doc.body]}));
    vi.advanceTimersByTime(260);
    expect(capturedShadows[1]?.querySelector('.fr-original-tooltip-text')?.textContent).toBe('Remember me');
    hideCompactOriginalTooltip();

    for (const role of ['menuitemcheckbox', 'menuitemradio', 'option', 'treeitem', 'checkbox', 'radio']) {
      const container = doc.createElement('div');
      container.setAttribute('role', role);
      const icon = doc.createElement('i');
      const text = doc.createElement('span');
      container.appendChild(icon);
      container.appendChild(text);
      doc.body.appendChild(container);
      setRect(text, {left: 60, top: 200, right: 140, bottom: 224, width: 80, height: 24});
      registerCompactOriginalTooltip(text, () => `Role ${role}`);

      onPointerOver(dispatch(icon, 'pointerover', {composedPath: () => [icon, container, doc.body]}));
      vi.advanceTimersByTime(260);
      expect(capturedShadows.at(-1)?.querySelector('.fr-original-tooltip-text')?.textContent).toBe(`Role ${role}`);
      hideCompactOriginalTooltip();
    }
  });

  it('resolves adaptive dark/light tooltip theme from config.theme, computed backgrounds, data-color-mode, and matchMedia', () => {
    const bgMap = new WeakMap<Element, string>();
    const throwingEls = new WeakSet<Element>();
    let prefersDark = false;

    const {doc, docAdd, capturedShadows} = installDom({
      getComputedStyle: (el: Element) => {
        if (throwingEls.has(el)) {
          throw new Error('style unavailable');
        }
        return {backgroundColor: bgMap.get(el) ?? 'rgba(0, 0, 0, 0)'};
      },
      matchMedia: () => ({matches: prefersDark}),
    });

    const wrapper = doc.createElement('div');
    const btn = doc.createElement('button');
    wrapper.appendChild(btn);
    doc.body.appendChild(wrapper);
    setRect(btn, {left: 80, top: 200, right: 160, bottom: 230, width: 80, height: 30});
    registerCompactOriginalTooltip(btn, () => 'Theme Target');

    const onPointerOver = getListener(docAdd, 'pointerover');
    const showAndReadTheme = () => {
      hideCompactOriginalTooltip();
      onPointerOver(dispatch(btn, 'pointerover'));
      vi.advanceTimersByTime(260);
      return capturedShadows.at(-1)?.querySelector('.fr-original-tooltip')?.getAttribute('data-fr-theme');
    };

    // 1. Explicit config.theme overrides computed background.
    bgMap.set(doc.body, 'rgb(255, 255, 255)');
    config.theme = 'dark';
    expect(showAndReadTheme()).toBe('dark');

    bgMap.set(doc.body, 'rgb(13, 17, 23)');
    config.theme = 'light';
    expect(showAndReadTheme()).toBe('light');

    // 2. Auto mode: dark computed background on light OS -> dark; skips transparent/low-alpha/throwing/unparseable colors.
    config.theme = 'auto';
    prefersDark = false;
    throwingEls.add(btn);
    bgMap.set(wrapper, 'rgba(0, 0, 0, 0.05)');
    bgMap.set(doc.body, 'rgb(13, 17, 23)');
    expect(showAndReadTheme()).toBe('dark');

    // 3. Auto mode: light computed background on dark OS -> light (no glare mismatch).
    throwingEls.delete(btn);
    prefersDark = true;
    bgMap.set(btn, 'transparent');
    bgMap.set(wrapper, 'rgb(0 0 0 / 5%)');
    bgMap.set(doc.body, 'rgb(255, 255, 255)');
    expect(showAndReadTheme()).toBe('light');

    // 4. CSS Color 4 space-separated rgb(r g b / a%) and rgb(r g b) parsing.
    bgMap.set(btn, '');
    bgMap.set(wrapper, 'rgb(13 17 23 / 80%)');
    expect(showAndReadTheme()).toBe('dark');

    bgMap.set(wrapper, 'rgba(240, 244, 248, 0.9)');
    expect(showAndReadTheme()).toBe('light');

    bgMap.set(wrapper, 'rgb(20 24 30)');
    expect(showAndReadTheme()).toBe('dark');

    // 5. All transparent up to documentElement -> falls back to data-color-mode="dark", then matchMedia.
    bgMap.set(wrapper, 'rgba(0, 0, 0, 0)');
    bgMap.set(doc.body, 'rgba(0, 0, 0, 0)');
    bgMap.set(doc.documentElement, 'rgba(0, 0, 0, 0)');
    prefersDark = false;
    doc.documentElement.setAttribute('data-color-mode', 'Dark');
    expect(showAndReadTheme()).toBe('dark');

    doc.documentElement.removeAttribute('data-color-mode');
    prefersDark = true;
    expect(showAndReadTheme()).toBe('dark');

    prefersDark = false;
    expect(showAndReadTheme()).toBe('light');

    // 6. Walking across a ShadowRoot skips non-element ShadowRoot node and reads host background.
    const shadowHost = doc.createElement('div');
    doc.body.appendChild(shadowHost);
    bgMap.set(shadowHost, 'rgb(13, 17, 23)');
    const openShadow = {
      nodeType: 11,
      host: shadowHost,
      parentElement: null,
      parentNode: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as ShadowRoot;
    const shadowBtn = doc.createElement('button');
    setRect(shadowBtn, {left: 80, top: 200, right: 160, bottom: 230, width: 80, height: 30});
    Object.defineProperty(shadowBtn, 'isConnected', {configurable: true, value: true});
    Object.defineProperty(shadowBtn, 'parentElement', {configurable: true, value: null});
    Object.defineProperty(shadowBtn, 'parentNode', {configurable: true, value: openShadow});
    Object.defineProperty(shadowBtn, 'getRootNode', {configurable: true, value: () => openShadow});
    bgMap.set(shadowBtn, 'transparent');
    registerCompactOriginalTooltip(shadowBtn, () => 'Shadow Dark');
    hideCompactOriginalTooltip();
    onPointerOver(dispatch(shadowBtn, 'pointerover', {composedPath: () => [shadowBtn, openShadow, shadowHost]}));
    vi.advanceTimersByTime(260);
    expect(capturedShadows.at(-1)?.querySelector('.fr-original-tooltip')?.getAttribute('data-fr-theme')).toBe('dark');
  });

  it('prunes disconnected owners on showTooltip, descendant lookup, visibilitychange, and pagehide without leaking listeners', () => {
    const {doc, docAdd, docRemove, winAdd, winRemove, capturedShadows} = installDom();

    // 1. showTooltip prunes disconnected owner (and detaches document/window/ShadowRoot listeners when last entry).
    const shadowHost = doc.createElement('div');
    doc.body.appendChild(shadowHost);
    const shadowAdd = vi.fn();
    const shadowRemove = vi.fn();
    const openShadow = {
      nodeType: 11,
      host: shadowHost,
      parentElement: null,
      parentNode: null,
      addEventListener: shadowAdd,
      removeEventListener: shadowRemove,
    } as unknown as ShadowRoot;
    const detachedInShadow = doc.createElement('button');
    let connected = true;
    Object.defineProperty(detachedInShadow, 'isConnected', {configurable: true, get: () => connected});
    Object.defineProperty(detachedInShadow, 'getRootNode', {configurable: true, value: () => openShadow});
    setRect(detachedInShadow, {left: 80, top: 200, right: 160, bottom: 230, width: 80, height: 30});

    registerCompactOriginalTooltip(detachedInShadow, () => 'Detached Shadow');
    getListener(docAdd, 'pointerover')(dispatch(detachedInShadow, 'pointerover'));
    connected = false;
    vi.advanceTimersByTime(260);
    expect(shadowRemove).toHaveBeenCalledTimes(4);
    expect(docRemove).toHaveBeenCalledTimes(9);
    expect(winRemove).toHaveBeenCalledTimes(2);

    // 2. findUniqueRegisteredDescendant prunes stale active detached owner and resolves live unique sibling.
    const containerBtn = doc.createElement('button');
    const icon = doc.createElement('svg');
    const staleSpan = doc.createElement('span');
    const liveSpan = doc.createElement('span');
    containerBtn.appendChild(icon);
    containerBtn.appendChild(staleSpan);
    containerBtn.appendChild(liveSpan);
    doc.body.appendChild(containerBtn);
    setRect(staleSpan, {left: 40, top: 200, right: 90, bottom: 224, width: 50, height: 24});
    setRect(liveSpan, {left: 100, top: 200, right: 160, bottom: 224, width: 60, height: 24});

    registerCompactOriginalTooltip(staleSpan, () => 'Stale');
    registerCompactOriginalTooltip(liveSpan, () => 'Live');

    const onPointerOver2 = getListener(docAdd, 'pointerover');
    onPointerOver2(dispatch(staleSpan, 'pointerover'));
    vi.advanceTimersByTime(260);
    expect(doc.getElementById('fluent-read-original-tooltip-container')).not.toBeNull();

    // Remove staleSpan from DOM without firing pointerout; hovering sibling icon prunes staleSpan (hiding its tooltip) and matches liveSpan.
    staleSpan.remove();
    onPointerOver2(dispatch(icon, 'pointerover', {composedPath: () => [icon, containerBtn, doc.body]}));
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();
    vi.advanceTimersByTime(260);
    expect(capturedShadows.at(-1)?.querySelector('.fr-original-tooltip-text')?.textContent).toBe('Live');

    // 3. visibilitychange (hidden) prunes remaining disconnected owner and detaches all listeners.
    liveSpan.remove();
    const removeBeforeVisibility = docRemove.mock.calls.length;
    const winRemoveBeforeVisibility = winRemove.mock.calls.length;
    Object.defineProperty(doc, 'hidden', {configurable: true, value: true});
    getListener(docAdd, 'visibilitychange')(dispatch(doc, 'visibilitychange'));
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();
    expect(docRemove.mock.calls.length - removeBeforeVisibility).toBe(9);
    expect(winRemove.mock.calls.length - winRemoveBeforeVisibility).toBe(2);

    // 4. pagehide prunes disconnected owners and detaches all listeners.
    const pageHideBtn = doc.createElement('button');
    doc.body.appendChild(pageHideBtn);
    setRect(pageHideBtn, {left: 80, top: 200, right: 160, bottom: 230, width: 80, height: 30});
    registerCompactOriginalTooltip(pageHideBtn, () => 'PageHide');
    pageHideBtn.remove();
    const removeBeforePageHide = docRemove.mock.calls.length;
    const winRemoveBeforePageHide = winRemove.mock.calls.length;
    getListener(winAdd, 'pagehide')(dispatch(doc, 'pagehide'));
    expect(docRemove.mock.calls.length - removeBeforePageHide).toBe(9);
    expect(winRemove.mock.calls.length - winRemoveBeforePageHide).toBe(2);
  });

  it('handles ambiguous multi-owner controls, re-registration with replaced control, and non-descendant lookups', () => {
    const {doc, docAdd, winAdd} = installDom();
    const container = doc.createElement('button');
    const icon = doc.createElement('svg');
    const first = doc.createElement('span');
    const second = doc.createElement('span');
    const unrelated = doc.createElement('div');
    container.append(icon, first, second);
    doc.body.append(container, unrelated);
    setRect(first, {left: 10, top: 100, right: 60, bottom: 120, width: 50, height: 20});
    setRect(second, {left: 70, top: 100, right: 120, bottom: 120, width: 50, height: 20});

    // 同一个控件下存在两个已登记 span 时，悬停图标不展示歧义提示
    registerCompactOriginalTooltip(first, () => 'First');
    registerCompactOriginalTooltip(second, () => 'Second');
    getListener(docAdd, 'pointerover')(dispatch(icon, 'pointerover', {composedPath: () => [icon, container, doc.body]}));
    vi.advanceTimersByTime(260);
    expect(doc.getElementById('fluent-read-original-tooltip-container')).toBeNull();

    // 重新挂载到另一个 button（触发 prev !== next 索引迁移）并清理旧控件集合
    const otherBtn = doc.createElement('button');
    const otherIcon = doc.createElement('svg');
    otherBtn.append(otherIcon);
    doc.body.append(otherBtn);
    otherBtn.append(first);
    registerCompactOriginalTooltip(first, () => 'First moved');
    getListener(docAdd, 'pointerover')(dispatch(otherIcon, 'pointerover', {composedPath: () => [otherIcon, otherBtn, doc.body]}));
    vi.advanceTimersByTime(260);
    expect(doc.getElementById('fluent-read-original-tooltip-container')).not.toBeNull();

    // 非子代节点的悬停不会匹配已登记候选
    getListener(docAdd, 'pointerover')(dispatch(unrelated, 'pointerover', {composedPath: () => [unrelated, doc.body]}));
    vi.advanceTimersByTime(260);

    // 卸载全部节点触发监听解绑
    first.remove();
    second.remove();
    getListener(winAdd, 'pagehide')(dispatch(doc, 'pagehide'));
    unregisterCompactOriginalTooltip(first);
    unregisterCompactOriginalTooltip(second);
  });
});
