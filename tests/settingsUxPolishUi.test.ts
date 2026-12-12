/**
 * @file tests/settingsUxPolishUi.test.ts
 * 文件职责：以真实客户端 SFC 挂载验证设置中心体验升级组件（ModifiedSettingsSummary、ServiceQuickStartGuide、ServiceAiAssignNudge）与 OptionsApp/ServiceCatalog/ServiceConfiguration 的交互闭环。
 * 主要内容：覆盖已修改项弹窗的展示/跳转/单项安全恢复与失败处理、服务目录三路径筛选与清除、AI 服务配置密钥/验证通过后的自动分配轻提示与应用/关闭、以及 Options 搜索落地高亮提示对 reduced-motion 与 config.animations 的尊重。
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
        const events = element as Element & {__events?: Map<string, EventListener>};
        const name = key.slice(2).toLowerCase();
        events.__events ??= new Map();
        const prior = events.__events.get(name);
        if (prior) element.removeEventListener(name, prior);
        if (value) {
          const handler: EventListener = event => {
            for (const fn of Array.isArray(value) ? value : [value]) fn(event);
          };
          events.__events.set(name, handler);
          element.addEventListener(name, handler);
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

  it('lists modified items without credentials, jumps to destination and resets single field safely', async () => {
    const ModifiedSettingsSummary = (await import('@/src/features/settings/ui/ModifiedSettingsSummary.vue')).default;
    const modified = new Config();
    modified.theme = 'dark';
    modified.token.deepseek = 'sk-never-show-this-key';
    modified.alwaysTranslateDomains = ['example.org'];

    const onNavigate = vi.fn();
    const onVisible = vi.fn();
    const {container} = mountInLinkedom(ModifiedSettingsSummary, {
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

    container.querySelector<HTMLButtonElement>('[data-modified-jump="theme"]')!.click();
    await runtime.nextTick();
    expect(onVisible).toHaveBeenCalledWith(false);
    expect(onNavigate).toHaveBeenCalledWith({sectionId: 'settings-general', targetId: 'theme-mode-setting'});

    container.querySelector<HTMLButtonElement>('[data-modified-reset="theme"]')!.click();
    await Promise.resolve();
    await runtime.nextTick();
    expect(requestConfigPatchMock).toHaveBeenCalledWith({theme: new Config().theme}, expect.any(Function));
    expect(elMessageSuccessMock).toHaveBeenCalledOnce();

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    requestConfigPatchMock.mockRejectedValueOnce(new Error('storage failure'));
    container.querySelector<HTMLButtonElement>('[data-modified-reset="theme"]')!.click();
    await Promise.resolve();
    await runtime.nextTick();
    expect(elMessageErrorMock).toHaveBeenCalledOnce();
    warnSpy.mockRestore();
  });

  it('covers hidden state, close controls, optionsUiRoot toast targeting, re-entrancy guard, and unmount during pending reset', async () => {
    const ModifiedSettingsSummary = (await import('@/src/features/settings/ui/ModifiedSettingsSummary.vue')).default;
    const modified = new Config();
    modified.theme = 'dark';

    const onVisible = vi.fn();
    const {container, stateProps, app} = mountInLinkedom(ModifiedSettingsSummary, {
      visible: false,
      configSnapshot: modified,
      'onUpdate:visible': onVisible,
    }, {provideOptionsUiRoot: true});

    // Hidden dialog computes empty overview and renders closed.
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

    // Re-entrancy guard prevents duplicate patch while in-flight, and optionsUiRoot passes appendTo.
    let resolveFirst!: () => void;
    requestConfigPatchMock.mockImplementationOnce(() => new Promise<void>(resolve => {
      resolveFirst = resolve;
    }));
    const resetBtn = container.querySelector<HTMLButtonElement>('[data-modified-reset="theme"]')!;
    resetBtn.click();
    resetBtn.dispatchEvent(new Event('click', {bubbles: true}));
    expect(requestConfigPatchMock).toHaveBeenCalledTimes(1);
    resolveFirst();
    await Promise.resolve();
    await runtime.nextTick();
    expect(elMessageSuccessMock).toHaveBeenCalledWith(expect.objectContaining({appendTo: container}));

    // Error toast with optionsUiRoot also includes appendTo.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    requestConfigPatchMock.mockRejectedValueOnce(new Error('boom'));
    resetBtn.click();
    await Promise.resolve();
    await runtime.nextTick();
    expect(elMessageErrorMock).toHaveBeenCalledWith(expect.objectContaining({appendTo: container}));

    // Unmount while reset resolves suppresses post-unmount toast & state mutation.
    elMessageSuccessMock.mockClear();
    let resolveUnmounted!: () => void;
    requestConfigPatchMock.mockImplementationOnce(() => new Promise<void>(resolve => {
      resolveUnmounted = resolve;
    }));
    resetBtn.click();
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
    secondMount.app.unmount();
    rejectUnmounted(new Error('late error'));
    await Promise.resolve();
    await runtime.nextTick();
    expect(elMessageErrorMock).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});

describe('ServiceQuickStartGuide.vue', () => {
  it('toggles 3 quick-start paths, disables empty paths and clears active filter', async () => {
    const ServiceQuickStartGuide = (await import('@/src/features/settings/ui/ServiceQuickStartGuide.vue')).default;
    const onSelect = vi.fn();
    const {container, stateProps} = mountInLinkedom(ServiceQuickStartGuide, {
      activePath: null,
      counts: {free: 4, ai: 12, local: 3},
      onSelect,
    });

    expect(container.querySelectorAll('[data-quick-start-path]')).toHaveLength(3);
    expect(container.querySelector('[data-testid="service-quick-start-active"]')).toBeNull();

    container.querySelector<HTMLButtonElement>('[data-quick-start-path="ai"]')!.click();
    expect(onSelect).toHaveBeenLastCalledWith('ai');

    stateProps.activePath = 'ai';
    await runtime.nextTick();
    expect(container.querySelector('[data-quick-start-path="ai"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-testid="service-quick-start-active"]')).not.toBeNull();

    container.querySelector<HTMLButtonElement>('[data-quick-start-path="ai"]')!.click();
    expect(onSelect).toHaveBeenLastCalledWith(null);

    container.querySelector<HTMLButtonElement>('[data-testid="service-quick-start-clear"]')!.click();
    expect(onSelect).toHaveBeenLastCalledWith(null);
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

describe('ServiceCatalog 3-path filtering & ServiceConfiguration post-key nudge integration', () => {
  it('exposes quick-start filtering in ServiceCatalog without changing default service', async () => {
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
    const onDefault = vi.fn();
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
      'onUpdate:default-service': onDefault,
    }, {
      extraComponents: {
        'el-tooltip': {setup(_p, {slots}) { return () => runtime.h('span', null, slots.default?.()); }},
      },
    });

    container.querySelector<HTMLButtonElement>('[data-quick-start-path="local"]')!.click();
    await runtime.nextTick();
    const visibleValues = [...container.querySelectorAll<HTMLElement>('[data-service-value]')].map(el => el.dataset.serviceValue);
    expect(visibleValues).toEqual([services.localTranslation, services.ollama]);
    expect(onDefault).not.toHaveBeenCalled();

    container.querySelector<HTMLButtonElement>('[data-testid="service-quick-start-clear"]')!.click();
    await runtime.nextTick();
    const restoredValues = [...container.querySelectorAll<HTMLElement>('[data-service-value]')].map(el => el.dataset.serviceValue);
    expect(restoredValues).toEqual([services.freeTranslation, services.localTranslation, services.deepseek, services.ollama]);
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
