/**
 * @file tests/useShadowTooltip.test.ts
 * 文件职责：验证 src/ui/useShadowTooltip.ts 在普通文档与 ShadowRoot 中的 teleported 自动切换、聚焦防重开、悬停驻留失焦与 Escape 隐藏行为。
 * 主要内容：使用 linkedom 与 Vue createRenderer 挂载测试宿主，覆盖 defaultTeleported 缺省与显式 true、ShadowRoot 与 Document 根检测、relatedTarget 来自 popper/外部/非元素、contentHovered 抑制 blur、Escape 隐藏及 hide 重置悬停状态。
 * 模块边界：仅验证纯 UI composable 逻辑，不依赖真实 Element Plus 浮层或浏览器布局引擎。
 */

import {parseHTML} from 'linkedom';
import {createRenderer, defineComponent, h, nextTick, ref} from 'vue';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {useShadowTooltip, type ShadowTooltipHandle, type ShadowTooltipInstance} from '@/src/ui/useShadowTooltip';

function createHost() {
  const {document, window} = parseHTML('<html><body><div id="app"></div></body></html>');
  vi.stubGlobal('document', document);
  vi.stubGlobal('window', window);
  vi.stubGlobal('Element', window.Element);
  class FakeShadowRoot {}
  vi.stubGlobal('ShadowRoot', FakeShadowRoot);

  const renderer = createRenderer<Node, Element>({
    patchProp() {},
    insert: (child, parent, anchor = null) => parent.insertBefore(child, anchor),
    remove: (child) => child.parentNode?.removeChild(child),
    createElement: (tag) => document.createElement(tag),
    createText: (text) => document.createTextNode(text),
    createComment: (text) => document.createComment(text),
    setText: (node, text) => { node.nodeValue = text; },
    setElementText: (el, text) => { el.textContent = text; },
    parentNode: (node) => node.parentNode as Element | null,
    nextSibling: (node) => node.nextSibling,
  });

  return {document, window, FakeShadowRoot, renderer};
}

describe('useShadowTooltip', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('disables teleported inside ShadowRoot and handles focus guard, hover blur, escape, and hide', async () => {
    const {document, FakeShadowRoot, renderer} = createHost();
    const trigger = ref<HTMLButtonElement | null>(null);
    const tooltip = ref<ShadowTooltipInstance | undefined>();
    let handle!: ShadowTooltipHandle;

    const Host = defineComponent({
      setup() {
        handle = useShadowTooltip({trigger, tooltip, popperSelector: '.test-popper'});
        return () => h('button', {
          ref: (el: unknown) => {
            if (el) {
              (el as any).getRootNode = () => new FakeShadowRoot();
            }
            trigger.value = el as HTMLButtonElement | null;
          },
        });
      },
    });

    const app = renderer.createApp(Host);
    app.mount(document.getElementById('app')!);
    await nextTick();

    expect(handle.teleported.value).toBe(false);

    // No tooltip ref attached yet: handlers safely no-op
    handle.openFromFocus({relatedTarget: null} as FocusEvent);
    handle.onTriggerBlur();
    handle.onTriggerEscape();

    const tooltipMock = {onOpen: vi.fn(), onClose: vi.fn(), hide: vi.fn()};
    tooltip.value = tooltipMock;

    // Focus from null or outside element opens tooltip
    const outside = document.createElement('span');
    document.body.append(outside);
    const evNull = {relatedTarget: null} as FocusEvent;
    const evOutside = {relatedTarget: outside} as unknown as FocusEvent;
    handle.openFromFocus(evNull);
    handle.openFromFocus(evOutside);
    expect(tooltipMock.onOpen).toHaveBeenCalledTimes(2);
    expect(tooltipMock.onOpen).toHaveBeenNthCalledWith(1, evNull);
    expect(tooltipMock.onOpen).toHaveBeenNthCalledWith(2, evOutside);

    // Focus returning from inside popper does NOT reopen tooltip
    const popper = document.createElement('div');
    popper.setAttribute('class', 'test-popper');
    const link = document.createElement('a');
    popper.append(link);
    document.body.append(popper);
    handle.openFromFocus({relatedTarget: link} as unknown as FocusEvent);
    expect(tooltipMock.onOpen).toHaveBeenCalledTimes(2);

    // Hovering content suppresses blur close until leave or tooltip hide
    handle.onContentEnter();
    expect(handle.contentHovered.value).toBe(true);
    handle.onTriggerBlur();
    expect(tooltipMock.onClose).not.toHaveBeenCalled();

    handle.onContentLeave();
    expect(handle.contentHovered.value).toBe(false);
    handle.onTriggerBlur();
    expect(tooltipMock.onClose).toHaveBeenCalledTimes(1);

    handle.onContentEnter();
    handle.onTriggerEscape();
    expect(tooltipMock.hide).toHaveBeenCalledTimes(1);
    handle.onTooltipHide();
    expect(handle.contentHovered.value).toBe(false);
    handle.onTriggerBlur();
    expect(tooltipMock.onClose).toHaveBeenCalledTimes(2);

    app.unmount();
  });

  it('enables teleported in regular Document and respects defaultTeleported option', async () => {
    const {document, renderer} = createHost();
    const trigger = ref<HTMLButtonElement | null>(null);
    const tooltip = ref<ShadowTooltipInstance | undefined>();
    let initialTeleported = false;
    let handle!: ShadowTooltipHandle;

    const Host = defineComponent({
      setup() {
        handle = useShadowTooltip({trigger, tooltip, popperSelector: '.doc-popper', defaultTeleported: true});
        initialTeleported = handle.teleported.value;
        return () => h('button', {
          ref: (el: unknown) => {
            if (el) {
              (el as any).getRootNode = () => document;
            }
            trigger.value = el as HTMLButtonElement | null;
          },
        });
      },
    });

    const app = renderer.createApp(Host);
    app.mount(document.getElementById('app')!);
    await nextTick();

    expect(initialTeleported).toBe(true);
    expect(handle.teleported.value).toBe(true);

    app.unmount();
  });
});
