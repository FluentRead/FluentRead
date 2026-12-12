/**
 * @file tests/settingsUxPolishUi.test.ts
 * 文件职责：以真实客户端 SFC 挂载验证设置中心体验升级组件（ModifiedSettingsSummary、ServiceAiAssignNudge）与 ServiceCatalog/ServiceConfiguration 的交互闭环。
 * 主要内容：覆盖已修改项弹窗的搜索、分类筛选、二次确认恢复默认、一键撤销、键盘 Escape、防重入与卸载清理；服务目录移除顶部快速上手卡片后的正常呈现；以及 AI 服务配置密钥后的自动分配轻提示与应用闭环。
 * 模块边界：受控 DOM 与端口测试，不依赖真实浏览器扩展运行时；纯算法测试见 settingsUxPolish.test.ts。
 */
import './helpers/vueDomFixture';
import * as runtime from 'vue';
import {parseHTML} from 'linkedom';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {Config} from '@/src/core/config/model';
import {options as catalogOptions, services} from '@/src/core/config/catalog';
import {settingsUxPolishChineseMessages} from '@/src/core/i18n/messages/settingsUxPolish';

const sendMessageMock = vi.fn();
const requestConfigPatchMock = vi.fn();
const elMessageSuccessMock = vi.fn();
const elMessageErrorMock = vi.fn();
const runtimeStoreConfig = new Config();

vi.mock('webextension-polyfill', () => ({
  default: {runtime: {sendMessage: (...args: unknown[]) => sendMessageMock(...args)}},
}));

vi.mock('@/src/services/config/store', () => ({
  get config() { return runtimeStoreConfig; },
  configReady: Promise.resolve(),
  subscribeConfig: () => () => undefined,
  requestConfigPatch: (...args: unknown[]) => requestConfigPatchMock(...args),
  waitForConfigPersistenceQueue: vi.fn().mockResolvedValue(undefined),
  requestConfigSave: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/src/ui/i18n', () => ({
  useUiI18n: () => ({
    language: runtime.ref('zh-CN'),
    t: (key: string, params?: Record<string, string | number>) => {
      const template = (settingsUxPolishChineseMessages as Record<string, string>)[key] ?? key;
      return template.replace(/\{([a-zA-Z0-9_]+)\}/gu, (placeholder, name) =>
        params?.[name] === undefined ? placeholder : String(params[name]));
    },
    translateLegacy: (text: string) => text,
  }),
}));

vi.mock('element-plus', () => ({
  ElMessage: {
    success: (...args: unknown[]) => elMessageSuccessMock(...args),
    error: (...args: unknown[]) => elMessageErrorMock(...args),
  },
  ElTabs: {},
  ElTabPane: {},
}));
vi.mock('element-plus/es/components/tabs/style/css', () => ({}));
vi.mock('@/src/features/settings/ui/services/FreeTranslationSettings.vue', () => ({default: {render: () => null}}));
vi.mock('@/src/features/settings/ui/services/CompositeTranslationSettings.vue', () => ({default: {render: () => null}}));
vi.mock('@/src/features/settings/ui/services/ModelVisionSettings.vue', () => ({default: {render: () => null}}));
vi.mock('@/src/features/settings/ui/services/PromptTemplateEditor.vue', () => ({default: {render: () => null}}));
vi.mock('@/src/features/settings/ui/services/RequestLimitSettings.vue', () => ({default: {render: () => null}}));
vi.mock('@/src/features/settings/ui/services/RequestHeaderSettings.vue', () => ({default: {render: () => null}}));
vi.mock('@/src/features/settings/ui/services/ServiceRepairReturn.vue', () => ({default: {render: () => null}}));
vi.mock('@/src/features/settings/ui/components/FieldHelp.vue', () => ({default: {render: () => null}}));
vi.mock('@/src/features/settings/ui/components/SegmentedControl.vue', () => ({default: {render: () => null}}));
vi.mock('@/src/ui/components/DownloadProgress.vue', () => ({default: {render: () => null}}));
vi.mock('@/src/features/settings/ui/services/ApiKeyList.vue', () => ({
  default: runtime.defineComponent({
    name: 'ApiKeyListStub',
    props: ['keys'],
    emits: ['update'],
    setup(_props, {emit}) {
      return () => runtime.h('input', {
        'data-testid': 'stub-api-key-input',
        onInput: (event: Event) => emit('update', 0, (event.target as HTMLInputElement).value),
      });
    },
  }),
}));

let mountedApps: runtime.App[] = [];

function mountInLinkedom(
  component: runtime.Component,
  props: Record<string, unknown>,
  options: {reducedMotion?: boolean; extraComponents?: Record<string, runtime.Component>; provideOptionsUiRoot?: boolean} = {},
) {
  const {window, document} = parseHTML('<html><body><div id="app"></div></body></html>');
  const reducedMotion = options.reducedMotion === true;
  Object.assign(window, {
    matchMedia: (query: string) => ({
      matches: query.includes('prefers-reduced-motion') ? reducedMotion : false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }),
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
  });
  window.HTMLElement.prototype.scrollTo = vi.fn();
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  for (const key of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'SVGElement', 'Event']) {
    vi.stubGlobal(key, key === 'window' ? window : (window as unknown as Record<string, unknown>)[key]);
  }
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('MutationObserver', class { observe() {} disconnect() {} });

  const renderer = runtime.createRenderer<Node, Element>({
    createElement: tag => runtime.markRaw(document.createElement(tag)),
    createText: text => runtime.markRaw(document.createTextNode(text)),
    createComment: text => runtime.markRaw(document.createComment(text)),
    insert: (node, parent, anchor) => parent.insertBefore(node, anchor ?? null),
    remove: node => node.parentNode?.removeChild(node),
    setText: (node, value) => { node.nodeValue = value; },
    setElementText: (element, value) => { element.textContent = value; },
    parentNode: node => node.parentNode as Element | null,
    nextSibling: node => node.nextSibling,
    patchProp: (element, key, _before, value) => {
      if (key.startsWith('onUpdate:')) return;
      if (/^on[A-Z]/u.test(key)) {
        const events = element as Element & {__events?: Map<string, {listener: EventListener; capture: boolean}>};
        const isCapture = key.endsWith('Capture');
        const rawName = isCapture ? key.slice(2, -7) : key.slice(2);
        const name = rawName.toLowerCase();
        const mapKey = `${name}:${isCapture ? 'capture' : 'bubble'}`;
        events.__events ??= new Map();
        const prior = events.__events.get(mapKey);
        if (prior) element.removeEventListener(name, prior.listener, prior.capture);
        if (value) {
          const handler: EventListener = event => {
            for (const fn of Array.isArray(value) ? value : [value]) fn(event);
          };
          events.__events.set(mapKey, {listener: handler, capture: isCapture});
          element.addEventListener(name, handler, isCapture);
        }
      } else if (key === 'value' && ['INPUT', 'TEXTAREA'].includes(element.tagName)) {
        (element as HTMLInputElement).value = value ?? '';
      } else if (key.startsWith('aria-') && value != null) {
        element.setAttribute(key, String(value));
      } else if (value == null || value === false) {
        element.removeAttribute(key);
      } else {
        element.setAttribute(key, value === true ? '' : String(value));
      }
    },
    setScopeId: (element, id) => element.setAttribute(id, ''),
    insertStaticContent: (content, parent, anchor) => {
      const box = document.createElement('div');
      box.innerHTML = content;
      const first = box.firstChild!;
      const last = box.lastChild!;
      for (const node of [...box.childNodes]) parent.insertBefore(node, anchor ?? null);
      return [first, last];
    },
  });

  const container = document.getElementById('app')!;
  const stateProps = runtime.reactive({...props});
  const app = renderer.createApp({
    render: () => runtime.h(component, stateProps),
  });
  app.component('el-dialog', runtime.defineComponent({
    props: {modelValue: Boolean, title: String},
    emits: ['update:modelValue'],
    setup(dialogProps, {emit, slots}) {
      return () => dialogProps.modelValue
        ? runtime.h('div', {'data-el-dialog': 'open', 'data-title': dialogProps.title}, [
            runtime.h('button', {
              type: 'button',
              'data-dialog-dismiss': '',
              onClick: () => emit('update:modelValue', false),
            }, 'dismiss'),
            slots.default?.(),
            runtime.h('div', {class: 'dialog-footer'}, slots.footer?.()),
          ])
        : null;
    },
  }));
  app.component('el-button', runtime.defineComponent({
    setup(_p, {attrs, slots}) {
      return () => runtime.h('button', {type: 'button', ...attrs}, slots.default?.());
    },
  }));
  if (options.provideOptionsUiRoot) {
    app.provide('fluentread:options-ui-root', container);
  }
  if (options.extraComponents) {
    for (const [name, comp] of Object.entries(options.extraComponents)) app.component(name, comp);
  }
  app.config.warnHandler = () => undefined;
  app.mount(container);
  mountedApps.push(app);
  return {container, stateProps, document, window, app};
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(runtimeStoreConfig, new Config());
  requestConfigPatchMock.mockResolvedValue(undefined);
  sendMessageMock.mockResolvedValue({success: true});
});

afterEach(() => {
  for (const app of mountedApps) app.unmount();
  mountedApps = [];
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('ModifiedSettingsSummary.vue', () => {
  it('renders empty state when config matches defaults', async () => {
    const ModifiedSettingsSummary = (await import('@/src/features/settings/ui/ModifiedSettingsSummary.vue')).default;
    const {container} = mountInLinkedom(ModifiedSettingsSummary, {
      visible: true,
      configSnapshot: new Config(),
    });
    expect(container.querySelector('[data-testid="modified-settings-empty"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="modified-settings-count"]')?.textContent).toContain('0');
  });

  it('lists modified items without credentials, filters by search & category, jumps, confirms reset and supports undo', async () => {
    const ModifiedSettingsSummary = (await import('@/src/features/settings/ui/ModifiedSettingsSummary.vue')).default;
    const modified = new Config();
    modified.theme = 'dark';
    modified.display = 0;
    modified.token.deepseek = 'sk-never-show-this-key';
    modified.alwaysTranslateDomains = ['example.org'];

    const onNavigate = vi.fn();
    const onVisible = vi.fn();
    const {container, stateProps, window} = mountInLinkedom(ModifiedSettingsSummary, {
      visible: true,
      configSnapshot: modified,
      'onUpdate:visible': onVisible,
      onNavigate,
    });

    expect(container.textContent).not.toContain('sk-never-show-this-key');
    expect(container.querySelector('[data-modified-key="theme"]')).not.toBeNull();
    expect(container.querySelector('[data-modified-reset="theme"]')).not.toBeNull();
    expect(container.querySelector('[data-modified-key="alwaysTranslateDomains"]')).not.toBeNull();
    expect(container.querySelector('[data-modified-reset="alwaysTranslateDomains"]')).toBeNull();
    expect(container.querySelector('[data-modified-non-resettable="alwaysTranslateDomains"]')).not.toBeNull();

    // Category filter chips filter and toggle back to 'all'.
    container.querySelector<HTMLButtonElement>('[data-modified-category="siteRules"]')!.click();
    await runtime.nextTick();
    expect(container.querySelectorAll('[data-modified-key]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="modified-settings-filtered-count"]')?.textContent).toContain('1 / 3');
    container.querySelector<HTMLButtonElement>('[data-modified-category="siteRules"]')!.click();
    await runtime.nextTick();
    expect(container.querySelectorAll('[data-modified-key]')).toHaveLength(3);
    container.querySelector<HTMLButtonElement>('[data-modified-category="all"]')!.click();
    await runtime.nextTick();
    expect(container.querySelectorAll('[data-modified-key]')).toHaveLength(3);

    // Search input filters, shows empty search state, clear filters button & clear search button work.
    const searchInput = container.querySelector<HTMLInputElement>('[data-testid="modified-settings-search-input"]')!;
    searchInput.value = 'no-such-setting-xyz';
    searchInput.dispatchEvent(new window.Event('input', {bubbles: true}));
    await runtime.nextTick();
    expect(container.querySelector('[data-testid="modified-settings-search-empty"]')).not.toBeNull();
    container.querySelector<HTMLButtonElement>('[data-testid="modified-settings-clear-filters"]')!.click();
    await runtime.nextTick();
    expect(container.querySelectorAll('[data-modified-key]')).toHaveLength(3);

    searchInput.value = 'theme';
    searchInput.dispatchEvent(new window.Event('input', {bubbles: true}));
    await runtime.nextTick();
    expect(container.querySelectorAll('[data-modified-key]')).toHaveLength(1);
    container.querySelector<HTMLButtonElement>('[data-testid="modified-settings-search-clear"]')!.click();
    await runtime.nextTick();
    expect(container.querySelectorAll('[data-modified-key]')).toHaveLength(3);

    // Escape clears search when not confirming, and does nothing when empty.
    const bodyEl = container.querySelector<HTMLElement>('.modified-overview-body')!;
    const dispatchEsc = () => {
      const event = new window.Event('keydown', {bubbles: true, cancelable: true});
      Object.assign(event, {key: 'Escape'});
      const stopSpy = vi.spyOn(event, 'stopPropagation');
      const preventSpy = vi.spyOn(event, 'preventDefault');
      bodyEl.dispatchEvent(event);
      return {stopSpy, preventSpy};
    };
    const idleEsc = dispatchEsc();
    expect(idleEsc.stopSpy).not.toHaveBeenCalled();

    searchInput.value = 'dark';
    searchInput.dispatchEvent(new window.Event('input', {bubbles: true}));
    await runtime.nextTick();
    const searchEsc = dispatchEsc();
    expect(searchEsc.stopSpy).toHaveBeenCalledOnce();
    expect(searchEsc.preventSpy).toHaveBeenCalledOnce();
    await runtime.nextTick();
    expect(searchInput.value).toBe('');

    // Two-step confirmation: clicking reset arms row without calling requestConfigPatch.
    container.querySelector<HTMLButtonElement>('[data-modified-reset="theme"]')!.click();
    await runtime.nextTick();
    expect(requestConfigPatchMock).not.toHaveBeenCalled();
    expect(container.querySelector('[data-modified-confirm-row="theme"]')).not.toBeNull();

    // Only one row can be confirming at a time; switching moves confirmation cleanly.
    container.querySelector<HTMLButtonElement>('[data-modified-reset="display"]')!.click();
    await runtime.nextTick();
    expect(container.querySelector('[data-modified-confirm-row="theme"]')).toBeNull();
    expect(container.querySelector('[data-modified-confirm-row="display"]')).not.toBeNull();

    // Clicking the same reset button again toggles confirmation off.
    container.querySelector<HTMLButtonElement>('[data-modified-reset="display"]')!.click();
    await runtime.nextTick();
    expect(container.querySelector('[data-modified-confirm-row="display"]')).toBeNull();

    // Escape cancels confirmation without closing dialog; cancel button also cancels confirmation.
    container.querySelector<HTMLButtonElement>('[data-modified-reset="theme"]')!.click();
    await runtime.nextTick();
    const confirmEsc = dispatchEsc();
    expect(confirmEsc.stopSpy).toHaveBeenCalledOnce();
    await runtime.nextTick();
    expect(container.querySelector('[data-modified-confirm-row="theme"]')).toBeNull();

    container.querySelector<HTMLButtonElement>('[data-modified-reset="theme"]')!.click();
    await runtime.nextTick();
    container.querySelector<HTMLButtonElement>('[data-modified-reset-cancel="theme"]')!.click();
    await runtime.nextTick();
    expect(container.querySelector('[data-modified-confirm-row="theme"]')).toBeNull();

    // Jump closes dialog and navigates.
    container.querySelector<HTMLButtonElement>('[data-modified-jump="theme"]')!.click();
    await runtime.nextTick();
    expect(onVisible).toHaveBeenCalledWith(false);
    expect(onNavigate).toHaveBeenCalledWith({sectionId: 'settings-general', targetId: 'theme-mode-setting'});

    // Confirming reset patches config and surfaces undo bar; undo restores previous value.
    container.querySelector<HTMLButtonElement>('[data-modified-reset="theme"]')!.click();
    await runtime.nextTick();
    container.querySelector<HTMLButtonElement>('[data-modified-reset-confirm="theme"]')!.click();
    await Promise.resolve();
    await runtime.nextTick();
    expect(requestConfigPatchMock).toHaveBeenCalledWith({theme: new Config().theme}, expect.any(Function));
    expect(elMessageSuccessMock).toHaveBeenCalledOnce();
    expect(container.querySelector('[data-testid="modified-settings-undo-bar"]')).not.toBeNull();

    // Undo restores previous value and clears undo bar.
    container.querySelector<HTMLButtonElement>('[data-modified-undo]')!.click();
    await Promise.resolve();
    await runtime.nextTick();
    expect(requestConfigPatchMock).toHaveBeenLastCalledWith({theme: 'dark'}, expect.any(Function));
    expect(container.querySelector('[data-testid="modified-settings-undo-bar"]')).toBeNull();

    // Reset error path surfaces error toast.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    requestConfigPatchMock.mockRejectedValueOnce(new Error('storage failure'));
    container.querySelector<HTMLButtonElement>('[data-modified-reset="theme"]')!.click();
    await runtime.nextTick();
    container.querySelector<HTMLButtonElement>('[data-modified-reset-confirm="theme"]')!.click();
    await Promise.resolve();
    await runtime.nextTick();
    expect(elMessageErrorMock).toHaveBeenCalledOnce();

    // Preserves selected category & confirming row when an unrelated setting updates, then auto-falls back when they disappear.
    container.querySelector<HTMLButtonElement>('[data-modified-category="general"]')!.click();
    await runtime.nextTick();
    container.querySelector<HTMLButtonElement>('[data-modified-reset="theme"]')!.click();
    await runtime.nextTick();
    const stillHasGeneralAndTheme = new Config();
    stillHasGeneralAndTheme.theme = 'dark';
    stillHasGeneralAndTheme.alwaysTranslateDomains = ['example.org'];
    stateProps.configSnapshot = stillHasGeneralAndTheme;
    await runtime.nextTick();
    expect(container.querySelector('[data-modified-category="general"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-modified-confirm-row="theme"]')).not.toBeNull();

    const onlySiteRules = new Config();
    onlySiteRules.alwaysTranslateDomains = ['example.org'];
    stateProps.configSnapshot = onlySiteRules;
    await runtime.nextTick();
    expect(container.querySelector('[data-modified-category="all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-modified-confirm-row]')).toBeNull();

    const anotherSiteRule = new Config();
    anotherSiteRule.alwaysTranslateDomains = ['example.org', 'example.net'];
    stateProps.configSnapshot = anotherSiteRule;
    await runtime.nextTick();
    expect(container.querySelector('[data-modified-category="all"]')?.getAttribute('aria-pressed')).toBe('true');
    warnSpy.mockRestore();
  });

  it('covers hidden state, close controls, optionsUiRoot toast targeting, undo error/dismiss, re-entrancy guards, and unmount during pending actions', async () => {
    const ModifiedSettingsSummary = (await import('@/src/features/settings/ui/ModifiedSettingsSummary.vue')).default;
    const modified = new Config();
    modified.theme = 'dark';

    const onVisible = vi.fn();
    const {container, stateProps, app} = mountInLinkedom(ModifiedSettingsSummary, {
      visible: false,
      configSnapshot: modified,
      'onUpdate:visible': onVisible,
    }, {provideOptionsUiRoot: true});

    // Hidden dialog renders closed; opening renders dialog.
    expect(container.querySelector('[data-el-dialog="open"]')).toBeNull();
    stateProps.visible = true;
    await runtime.nextTick();
    expect(container.querySelector('[data-el-dialog="open"]')).not.toBeNull();

    // Dialog v-model dismiss & footer close button both emit update:visible(false).
    container.querySelector<HTMLButtonElement>('[data-dialog-dismiss]')!.click();
    container.querySelector<HTMLButtonElement>('.dialog-footer button')!.click();
    expect(onVisible).toHaveBeenCalledTimes(2);
    expect(onVisible).toHaveBeenNthCalledWith(1, false);
    expect(onVisible).toHaveBeenNthCalledWith(2, false);

    // Re-entrancy guard prevents duplicate patch while reset is in-flight, and optionsUiRoot passes appendTo.
    let resolveFirst!: () => void;
    requestConfigPatchMock.mockImplementationOnce(() => new Promise<void>(resolve => {
      resolveFirst = resolve;
    }));
    container.querySelector<HTMLButtonElement>('[data-modified-reset="theme"]')!.click();
    await runtime.nextTick();
    const confirmBtn = container.querySelector<HTMLButtonElement>('[data-modified-reset-confirm="theme"]')!;
    confirmBtn.click();
    confirmBtn.dispatchEvent(new Event('click', {bubbles: true}));
    expect(requestConfigPatchMock).toHaveBeenCalledTimes(1);
    resolveFirst();
    await Promise.resolve();
    await runtime.nextTick();
    expect(elMessageSuccessMock).toHaveBeenCalledWith(expect.objectContaining({appendTo: container}));

    // Undo re-entrancy guard & undo failure toast with optionsUiRoot.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let rejectUndo!: (err: Error) => void;
    requestConfigPatchMock.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {
      rejectUndo = reject;
    }));
    const undoBtn = container.querySelector<HTMLButtonElement>('[data-modified-undo]')!;
    undoBtn.click();
    undoBtn.dispatchEvent(new Event('click', {bubbles: true}));
    expect(requestConfigPatchMock).toHaveBeenCalledTimes(2);
    rejectUndo(new Error('undo failed'));
    await Promise.resolve();
    await runtime.nextTick();
    expect(elMessageErrorMock).toHaveBeenCalledWith(expect.objectContaining({appendTo: container}));

    // Dismissing undo bar clears it; closing dialog clears state.
    container.querySelector<HTMLButtonElement>('[data-modified-undo-dismiss]')!.click();
    await runtime.nextTick();
    expect(container.querySelector('[data-testid="modified-settings-undo-bar"]')).toBeNull();

    stateProps.visible = false;
    await runtime.nextTick();
    stateProps.visible = true;
    await runtime.nextTick();

    // Error toast on reset with optionsUiRoot also includes appendTo.
    elMessageErrorMock.mockClear();
    requestConfigPatchMock.mockRejectedValueOnce(new Error('boom'));
    container.querySelector<HTMLButtonElement>('[data-modified-reset="theme"]')!.click();
    await runtime.nextTick();
    container.querySelector<HTMLButtonElement>('[data-modified-reset-confirm="theme"]')!.click();
    await Promise.resolve();
    await runtime.nextTick();
    expect(elMessageErrorMock).toHaveBeenCalledWith(expect.objectContaining({appendTo: container}));

    // Unmount while reset resolves suppresses post-unmount toast & state mutation.
    elMessageSuccessMock.mockClear();
    let resolveUnmounted!: () => void;
    requestConfigPatchMock.mockImplementationOnce(() => new Promise<void>(resolve => {
      resolveUnmounted = resolve;
    }));
    container.querySelector<HTMLButtonElement>('[data-modified-reset-confirm="theme"]')!.click();
    app.unmount();
    resolveUnmounted();
    await Promise.resolve();
    await runtime.nextTick();
    expect(elMessageSuccessMock).not.toHaveBeenCalled();

    // Unmount while reset rejects suppresses post-unmount error toast.
    const secondMount = mountInLinkedom(ModifiedSettingsSummary, {
      visible: true,
      configSnapshot: modified,
    });
    elMessageErrorMock.mockClear();
    let rejectUnmounted!: (err: Error) => void;
    requestConfigPatchMock.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {
      rejectUnmounted = reject;
    }));
    secondMount.container.querySelector<HTMLButtonElement>('[data-modified-reset="theme"]')!.click();
    await runtime.nextTick();
    secondMount.container.querySelector<HTMLButtonElement>('[data-modified-reset-confirm="theme"]')!.click();
    secondMount.app.unmount();
    rejectUnmounted(new Error('late error'));
    await Promise.resolve();
    await runtime.nextTick();
    expect(elMessageErrorMock).not.toHaveBeenCalled();

    // Unmount while undo resolves or rejects suppresses post-unmount toasts.
    const thirdMount = mountInLinkedom(ModifiedSettingsSummary, {
      visible: true,
      configSnapshot: modified,
    });
    thirdMount.container.querySelector<HTMLButtonElement>('[data-modified-reset="theme"]')!.click();
    await runtime.nextTick();
    thirdMount.container.querySelector<HTMLButtonElement>('[data-modified-reset-confirm="theme"]')!.click();
    await Promise.resolve();
    await runtime.nextTick();
    elMessageSuccessMock.mockClear();
    let resolveUndoUnmounted!: () => void;
    requestConfigPatchMock.mockImplementationOnce(() => new Promise<void>(resolve => {
      resolveUndoUnmounted = resolve;
    }));
    thirdMount.container.querySelector<HTMLButtonElement>('[data-modified-undo]')!.click();
    thirdMount.app.unmount();
    resolveUndoUnmounted();
    await Promise.resolve();
    await runtime.nextTick();
    expect(elMessageSuccessMock).not.toHaveBeenCalled();

    const fourthMount = mountInLinkedom(ModifiedSettingsSummary, {
      visible: true,
      configSnapshot: modified,
    });
    fourthMount.container.querySelector<HTMLButtonElement>('[data-modified-reset="theme"]')!.click();
    await runtime.nextTick();
    fourthMount.container.querySelector<HTMLButtonElement>('[data-modified-reset-confirm="theme"]')!.click();
    await Promise.resolve();
    await runtime.nextTick();
    elMessageErrorMock.mockClear();
    let rejectUndoUnmounted!: (err: Error) => void;
    requestConfigPatchMock.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {
      rejectUndoUnmounted = reject;
    }));
    fourthMount.container.querySelector<HTMLButtonElement>('[data-modified-undo]')!.click();
    fourthMount.app.unmount();
    rejectUndoUnmounted(new Error('late undo error'));
    await Promise.resolve();
    await runtime.nextTick();
    expect(elMessageErrorMock).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('renders scalar state tones and structured composite diff segments with unchanged context cleanly', async () => {
    const ModifiedSettingsSummary = (await import('@/src/features/settings/ui/ModifiedSettingsSummary.vue')).default;
    const modified = new Config();
    modified.on = false; // scalar tone 'off'
    modified.autoTranslate = true; // scalar tone 'on'
    modified.to = 'en'; // scalar tone 'neutral'
    modified.writing = {
      ...modified.writing,
      service: services.deepseek,
      length: 'short',
      referenceLanguage: 'ui',
      customPrompt: 'concise',
    };
    modified.harness = {
      ...modified.harness,
      enabled: true,
      service: services.deepseek,
      memoryEnabled: true,
    };
    modified.videoSubtitleAppearance = {
      ...modified.videoSubtitleAppearance,
      skin: 'glass',
      fontScale: 120,
      readingAnnotation: true,
    };
    modified.shareCard = {
      ...modified.shareCard,
      theme: 'sky',
      format: 'square',
      fontSize: 'large',
    };
    modified.contextMenuEntries = {
      ...modified.contextMenuEntries,
      translatePage: false,
    };
    modified.excludedLanguages = ['en', 'ja'];
    const removedBaseline = new Config();
    removedBaseline.videoSubtitleAppearance = {...removedBaseline.videoSubtitleAppearance, readingAnnotation: true};

    const {container, window} = mountInLinkedom(ModifiedSettingsSummary, {
      visible: true,
      configSnapshot: modified,
    });

    // Scalar diffs render cleanly with tone classes.
    expect(container.querySelector('[data-modified-key="on"] .modified-val-after.is-tone-off')).not.toBeNull();
    expect(container.querySelector('[data-modified-key="autoTranslate"] .modified-val-after.is-tone-on')).not.toBeNull();
    expect(container.querySelector('[data-modified-key="to"] .modified-val-after.is-tone-neutral')).not.toBeNull();

    // Composite writing & harness items render structured diff segments without redundant default caption.
    const writingRow = container.querySelector('[data-modified-key="writing"]')!;
    expect(writingRow.querySelector('[data-modified-diff-mode="segments"]')).not.toBeNull();
    expect(writingRow.querySelectorAll('[data-modified-segment="added"]').length).toBeGreaterThanOrEqual(3);
    expect(writingRow.querySelector('[data-modified-default]')).toBeNull();

    const harnessRow = container.querySelector('[data-modified-key="harness"]')!;
    expect(harnessRow.querySelector('[data-modified-segment="changed"]')?.textContent).toContain('开启');
    expect(harnessRow.querySelector('[data-modified-default]')).toBeNull();

    // Video subtitle appearance renders labeled changed segment (`字号：100% → 120%`).
    const videoRow = container.querySelector('[data-modified-key="videoSubtitleAppearance"]')!;
    expect(videoRow.textContent).toContain('字号：');

    // Interface visibility with all keys changed renders structured segments cleanly without default caption.
    const allChangedVisibility = new Config();
    allChangedVisibility.interfaceVisibility = Object.fromEntries(
      Object.keys(allChangedVisibility.interfaceVisibility).map(k => [k, false]),
    ) as typeof allChangedVisibility.interfaceVisibility;
    const zeroUnchangedMount = mountInLinkedom(ModifiedSettingsSummary, {
      visible: true,
      configSnapshot: allChangedVisibility,
    });
    const visRow = zeroUnchangedMount.container.querySelector('[data-modified-key="interfaceVisibility"]')!;
    expect(visRow.querySelector('[data-modified-diff-mode="segments"]')).not.toBeNull();
    expect(visRow.querySelector('[data-modified-default]')).toBeNull();

    // Triggering removed chip by removing an active item in excludedLanguages (default has zh-CN -> replace with empty/other, or privacy categories).
    modified.privacyProtection = {
      ...modified.privacyProtection,
      enabled: true,
      categories: ['email'],
    };
    const second = mountInLinkedom(ModifiedSettingsSummary, {
      visible: true,
      configSnapshot: modified,
    });
    expect(second.container.querySelector('[data-modified-key="privacyProtection"] [data-modified-segment="changed"]')).not.toBeNull();

    // Removed segment branch: default writing has hotkey, clearing hotkey removes `快捷键 Alt+Shift+W` and adds `无快捷键`.
    const withRemoved = new Config();
    withRemoved.writing = {...withRemoved.writing, writingHotkey: ''};
    const third = mountInLinkedom(ModifiedSettingsSummary, {
      visible: true,
      configSnapshot: withRemoved,
    });
    expect(third.container.querySelector('[data-modified-key="writing"] [data-modified-segment="removed"]')).not.toBeNull();

    // Contextual service items (kicker + short label + labeled added segment + contextual toast label on reset).
    const withContextAndThinking = new Config();
    withContextAndThinking.proxy = {...withContextAndThinking.proxy, deepseek: 'https://proxy.example.com/v1'};
    withContextAndThinking.modelThinking = {...withContextAndThinking.modelThinking, deepseek: {'deepseek-flash': 'medium'}};
    const fourth = mountInLinkedom(ModifiedSettingsSummary, {
      visible: true,
      configSnapshot: withContextAndThinking,
    });
    const proxyRow = fourth.container.querySelector('[data-modified-key="proxy.deepseek"]')!;
    expect(proxyRow.querySelector('[data-modified-context]')?.textContent?.trim()).toBe('DeepSeek');
    expect(proxyRow.querySelector('.modified-item-label')?.textContent?.trim()).toBe('代理地址');
    expect(proxyRow.querySelector('[data-modified-non-resettable="proxy.deepseek"]')).not.toBeNull();
    expect(proxyRow.querySelector('[data-modified-reset="proxy.deepseek"]')).toBeNull();
    const thinkingRow = fourth.container.querySelector('[data-modified-key="modelThinking.deepseek"]')!;
    expect(thinkingRow.querySelector('[data-modified-segment="added"]')?.textContent).toContain('deepseek-flash：');
    expect(thinkingRow.querySelector('[data-modified-segment="added"]')?.textContent).toContain('中');

    elMessageSuccessMock.mockClear();
    fourth.container.querySelector<HTMLButtonElement>('[data-modified-reset="modelThinking.deepseek"]')!.click();
    await runtime.nextTick();
    fourth.container.querySelector<HTMLButtonElement>('[data-modified-reset-confirm="modelThinking.deepseek"]')!.click();
    await Promise.resolve();
    await runtime.nextTick();
    expect(elMessageSuccessMock).toHaveBeenCalledWith(expect.stringContaining('DeepSeek · 模型 Thinking'));

    // Switching category while search has no results handles null groupsListRef cleanly.
    const searchInput = container.querySelector<HTMLInputElement>('[data-testid="modified-settings-search-input"]')!;
    searchInput.value = 'definitely-missing-xyz';
    searchInput.dispatchEvent(new window.Event('input', {bubbles: true}));
    await runtime.nextTick();
    container.querySelector<HTMLButtonElement>('[data-modified-category="tools"]')!.click();
    await runtime.nextTick();
    expect(container.querySelector('[data-testid="modified-settings-search-empty"]')).not.toBeNull();
  });
});

describe('ServiceAiAssignNudge.vue', () => {
  it('renders copy for both/reading-only/writing-only modes and emits apply & dismiss', async () => {
    const ServiceAiAssignNudge = (await import('@/src/features/settings/ui/services/ServiceAiAssignNudge.vue')).default;
    const onApply = vi.fn();
    const onDismiss = vi.fn();
    const {container, stateProps} = mountInLinkedom(ServiceAiAssignNudge, {
      plan: {eligible: true, targets: ['reading', 'writing'], mode: 'both'},
      serviceLabel: 'DeepSeek',
      onApply,
      onDismiss,
    });

    expect(container.querySelector('[data-testid="service-ai-assign-nudge"]')?.textContent).toContain('DeepSeek');
    container.querySelector<HTMLButtonElement>('[data-testid="service-ai-assign-apply"]')!.click();
    container.querySelector<HTMLButtonElement>('[data-testid="service-ai-assign-dismiss"]')!.click();
    expect(onApply).toHaveBeenCalledOnce();
    expect(onDismiss).toHaveBeenCalledOnce();

    stateProps.plan = {eligible: true, targets: ['reading'], mode: 'reading-only'};
    await runtime.nextTick();
    expect(container.querySelector('[data-testid="service-ai-assign-apply"]')?.textContent).toContain('讲解');

    stateProps.plan = {eligible: true, targets: ['writing'], mode: 'writing-only'};
    await runtime.nextTick();
    expect(container.querySelector('[data-testid="service-ai-assign-apply"]')?.textContent).toContain('写作');

    stateProps.plan = {eligible: false, targets: [], mode: 'none'};
    await runtime.nextTick();
    expect(container.querySelector('[data-testid="service-ai-assign-nudge"]')).toBeNull();
  });
});

describe('ServiceCatalog layout & ServiceConfiguration post-key nudge integration', () => {
  it('renders ServiceCatalog directly without top quick-start guide cards', async () => {
    const ServiceCatalog = (await import('@/src/features/settings/ui/services/ServiceCatalog.vue')).default;
    const config = runtime.reactive(new Config());
    const catalogServices = [
      {value: 'machine', label: 'Machine', disabled: true},
      {value: services.freeTranslation, label: '免费翻译'},
      {value: services.localTranslation, label: '本地翻译'},
      {value: 'ai', label: 'AI', disabled: true},
      {value: services.deepseek, label: 'DeepSeek'},
      {value: services.ollama, label: 'Ollama'},
    ];
    const {container} = mountInLinkedom(ServiceCatalog, {
      active: true,
      context: config,
      service: services.freeTranslation,
      defaultService: services.freeTranslation,
      services: catalogServices,
      favoriteServices: [],
      configuredServices: [],
      modelOptions: [],
      showModel: false,
      maximumModels: 5,
      maximumModelLength: 64,
      customModelCount: 0,
      allowCustomModels: false,
    }, {
      extraComponents: {
        'el-tooltip': {setup(_p, {slots}) { return () => runtime.h('span', null, slots.default?.()); }},
      },
    });

    expect(container.querySelector('[data-testid="service-quick-start-guide"]')).toBeNull();
    const visibleValues = [...container.querySelectorAll<HTMLElement>('[data-service-value]')].map(el => el.dataset.serviceValue);
    expect(visibleValues).toEqual([services.freeTranslation, services.localTranslation, services.deepseek, services.ollama]);
  });

  it('surfaces post-API-key auto-assign nudge in ServiceConfiguration, supports dismiss and one-click apply', async () => {
    const ServiceConfiguration = (await import('@/src/features/settings/ui/services/ServiceConfiguration.vue')).default;
    const config = runtime.reactive(new Config());
    config.service = services.microsoft;
    config.apiKeys.deepseek = [''];
    config.token.deepseek = '';

    const {container, window} = mountInLinkedom(ServiceConfiguration, {
      active: true,
      config,
      service: services.deepseek,
      selectedModelThinking: false,
      options: catalogOptions,
      isValidAzureEndpoint: () => true,
      compute: {showAI: true, showModel: true, showToken: true, requireApiKey: true, showServiceSecret: false},
    }, {
      extraComponents: {
        'el-tabs': {setup(_p, {slots}) { return () => runtime.h('div', null, slots.default?.()); }},
        'el-tab-pane': {setup(_p, {slots}) { return () => runtime.h('div', null, slots.default?.()); }},
        'el-input': {setup(_p, {attrs}) { return () => runtime.h('input', attrs); }},
        'el-select': {setup(_p, {slots}) { return () => runtime.h('select', null, slots.default?.()); }},
        'el-option': {setup(_p, {slots}) { return () => runtime.h('option', null, slots.default?.()); }},
        'el-switch': {setup(_p, {attrs}) { return () => runtime.h('input', {type: 'checkbox', ...attrs}); }},
        'el-tooltip': {setup(_p, {slots}) { return () => runtime.h('span', null, slots.default?.()); }},
      },
    });

    expect(container.querySelector('[data-testid="service-ai-assign-nudge"]')).toBeNull();

    const keyInput = container.querySelector<HTMLInputElement>('[data-testid="stub-api-key-input"]')!;
    keyInput.value = 'sk-valid-deepseek-key';
    keyInput.dispatchEvent(new window.Event('input', {bubbles: true}));
    await runtime.nextTick();
    await runtime.nextTick();

    const nudge = container.querySelector('[data-testid="service-ai-assign-nudge"]');
    expect(nudge).not.toBeNull();
    expect(nudge?.textContent).toContain('DeepSeek');

    container.querySelector<HTMLButtonElement>('[data-testid="service-ai-assign-apply"]')!.click();
    await runtime.nextTick();
    expect(config.harness.service).toBe(services.deepseek);
    expect(config.writing.service).toBe(services.deepseek);
    expect(elMessageSuccessMock).toHaveBeenCalledOnce();
    expect(container.querySelector('[data-testid="service-ai-assign-nudge"]')).toBeNull();
  });
});
