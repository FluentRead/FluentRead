/**
 * @file tests/compactOriginalTooltip.test.ts
 * 文件职责：验证紧凑替换元素原文提示浮层的注册、延迟显示、定位钳制、主题样式、隐藏时机与零残留清理语义。
 * 主要内容：使用 linkedom 与假计时器覆盖 closed Shadow DOM 创建、宿主零改动、option/optgroup 忽略、hover 与 :focus-visible 触发（含不支持回退）、composedPath/子节点/ShadowRoot 解析、<a>.host 防误判、视口边界翻转与钳制、多语言前缀、所有退出事件、注销与完全清理。
 * 模块边界：仅验证 compactOriginalTooltip 模块自身行为，不接入全文翻译 runtime、翻译请求或真实浏览器渲染。
 */
import {parseHTML} from 'linkedom';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
const mockConfig = vi.hoisted(() => ({uiLanguage: 'zh-CN'}));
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

function installDom(options?: {innerWidth?: number; innerHeight?: number; hasDefaultView?: boolean}) {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  const doc = dom.document as Document;
  const winAdd = vi.fn();
  const winRemove = vi.fn();
  const win = {
    innerWidth: options?.innerWidth ?? 800,
    innerHeight: options?.innerHeight ?? 600,
    addEventListener: winAdd,
    removeEventListener: winRemove,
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

  beforeEach(() => {
    vi.useFakeTimers();
    config.uiLanguage = 'zh-CN';
  });

  afterEach(() => {
    cleanupCompactOriginalTooltip();
    vi.useRealTimers();
    config.uiLanguage = originalUiLanguage;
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
    expect(shadow.querySelector('.fr-original-tooltip-label')?.textContent).toBe('原文');
    // Preserves exact original text and never interprets HTML.
    expect(shadow.querySelector('.fr-original-tooltip-text')?.textContent).toBe('<b>Star</b>  ');
    const styleText = shadow.querySelector('style')?.textContent ?? '';
    expect(styleText).toContain('prefers-color-scheme: dark');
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
});
