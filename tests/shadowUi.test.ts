import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';

const mocks = vi.hoisted(() => ({
  createApp: vi.fn(),
  createShadowRootUi: vi.fn(),
  browser: {runtime: {sendMessage: vi.fn()}},
}));

vi.mock('vue', () => ({createApp: mocks.createApp}));
vi.mock('wxt/utils/content-script-ui/shadow-root', () => ({
  createShadowRootUi: mocks.createShadowRootUi,
}));
vi.mock('webextension-polyfill', () => ({default: mocks.browser}));
vi.mock('wxt/browser', () => ({browser: mocks.browser}));
vi.mock('@/src/ui/i18n', () => ({createUiI18nPlugin: vi.fn(() => ({}))}));
vi.mock('@/src/app/ui/registerUiPorts', () => ({ensureAppUiPortsRegistered: vi.fn(), ensureSharedUiPortsRegistered: vi.fn()}));

import {configureShadowUiDefaults, createVueShadowUi} from '@/src/platform/shadow-ui';
import {ensureAppShadowUiDefaults} from '@/src/app/content/shadowUiDefaults';

function shadowUi() {
  const attributes = new Map<string, string>();
  const host = {
    id: '',
    setAttribute: vi.fn((name: string, value: string) => attributes.set(name, value)),
  };
  return {
    attributes,
    host,
    ui: {
      shadowHost: host,
      mount: vi.fn(),
      remove: vi.fn(),
    },
  };
}

beforeEach(() => {
  ensureAppShadowUiDefaults();
  mocks.createApp.mockReset();
  mocks.createShadowRootUi.mockReset();
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('Vue Shadow UI 平台适配器', () => {
  it('releases an app when the content context invalidates synchronously during its mount', async () => {
    const {window, document} = parseHTML('<html><head></head><body></body></html>');
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    const actual = await vi.importActual<typeof import('wxt/utils/content-script-ui/shadow-root')>('wxt/utils/content-script-ui/shadow-root');
    mocks.createShadowRootUi.mockImplementation(actual.createShadowRootUi);
    let invalidate!: () => void;
    const ctx = {isInvalid: false, onInvalidated: (callback: () => void) => { invalidate = callback; }};
    const app = {use: vi.fn(), mount: vi.fn(() => {ctx.isInvalid = true; invalidate(); return {}; }), unmount: vi.fn()};
    mocks.createApp.mockReturnValue(app);
    await expect(createVueShadowUi(ctx as never, {name: 'invalidated-during-mount', hostId: 'invalidated-during-mount', component: {}}))
      .rejects.toMatchObject({name: 'AbortError'});
    expect(app.unmount).toHaveBeenCalledOnce();
    expect(document.getElementById('invalidated-during-mount')).toBeNull();
  });

  it('does not mount when the context invalidates during app configuration', async () => {
    const {window, document} = parseHTML('<html><head></head><body></body></html>');
    vi.stubGlobal('window', window); vi.stubGlobal('document', document);
    const actual = await vi.importActual<typeof import('wxt/utils/content-script-ui/shadow-root')>('wxt/utils/content-script-ui/shadow-root');
    mocks.createShadowRootUi.mockImplementation(actual.createShadowRootUi);
    let invalidate!: () => void;
    const ctx = {isInvalid: false, onInvalidated: (callback: () => void) => {invalidate = callback;}};
    const app = {use: vi.fn(), mount: vi.fn(), unmount: vi.fn()};
    mocks.createApp.mockReturnValue(app);
    await expect(createVueShadowUi(ctx as never, {
      name: 'invalidated-during-config', hostId: 'invalidated-during-config', component: {},
      configureApp: () => {ctx.isInvalid = true; invalidate();},
    })).rejects.toMatchObject({name: 'AbortError'});
    expect(app.mount).not.toHaveBeenCalled();
    expect(app.unmount).toHaveBeenCalledOnce();
    expect(document.getElementById('invalidated-during-config')).toBeNull();
  });

  it('unmounts a real Vue component invalidated in its mounted hook', async () => {
    const {window, document} = parseHTML('<html><head></head><body></body></html>');
    vi.stubGlobal('window', window); vi.stubGlobal('document', document);
    vi.stubGlobal('Element', window.Element); vi.stubGlobal('SVGElement', window.SVGElement);
    const actualWxt = await vi.importActual<typeof import('wxt/utils/content-script-ui/shadow-root')>('wxt/utils/content-script-ui/shadow-root');
    mocks.createShadowRootUi.mockImplementation(actualWxt.createShadowRootUi);
    const vue = await vi.importActual<typeof import('vue')>('vue');
    mocks.createApp.mockImplementation(vue.createApp);
    let invalidate!: () => void;
    const ctx = {isInvalid: false, onInvalidated: (callback: () => void) => {invalidate = callback;}};
    const mounted = vi.fn(), unmounted = vi.fn();
    const component = vue.defineComponent({setup() {
      vue.onMounted(() => {mounted(); ctx.isInvalid = true; invalidate();});
      vue.onUnmounted(unmounted);
      return () => vue.h('button', 'test');
    }});
    await expect(createVueShadowUi(ctx as never, {name: 'invalidated-real-vue', hostId: 'invalidated-real-vue', component, configureApp: () => {}}))
      .rejects.toMatchObject({name: 'AbortError'});
    expect(mounted).toHaveBeenCalledOnce();
    expect(unmounted).toHaveBeenCalledOnce();
    expect(document.getElementById('invalidated-real-vue')).toBeNull();
  });
  it.each([false, true])('实际 WXT 宿主跨延迟 body 替换保留同一组件，失效时正常卸载（viewport=%s）', async viewport => {
    const {window, document} = parseHTML('<html><head></head><body><main>First page</main></body></html>');
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    const actual = await vi.importActual<typeof import('wxt/utils/content-script-ui/shadow-root')>('wxt/utils/content-script-ui/shadow-root');
    mocks.createShadowRootUi.mockImplementation(actual.createShadowRootUi);
    const instance = {state: 'retained'};
    const app = {use: vi.fn(), mount: vi.fn(() => instance), unmount: vi.fn()};
    mocks.createApp.mockReturnValue(app);
    const invalidated = vi.fn();
    const ui = await createVueShadowUi({isInvalid: false, onInvalidated: invalidated} as never, {
      name: 'navigation-ui', hostId: 'navigation-host', component: {}, viewport,
    });
    const host = ui.shadowHost;
    const container = ui.uiContainer;
    const routeChecks: boolean[] = [];
    document.addEventListener('fluentread-route-change', () => routeChecks.push(Boolean(document.getElementById('navigation-host'))));
    vi.useFakeTimers();
    for (const delay of [0, 34, 572, 1000]) {
      document.dispatchEvent(new window.Event('fluentread-route-change'));
      const oldBody = document.body;
      setTimeout(() => {
        const body = document.createElement('body');
        body.innerHTML = `<main>Next page after ${delay}ms</main>`;
        oldBody.replaceWith(body);
      }, delay);
      await vi.advanceTimersByTimeAsync(delay);
      expect(oldBody.isConnected).toBe(false);
      expect(document.getElementById('navigation-host')).toBe(host);
      expect(host.parentElement).toBe(document.documentElement);
      expect(ui.uiContainer).toBe(container);
      expect(ui.mounted?.instance).toBe(instance);
    }
    expect(routeChecks).toEqual([true, true, true, true]);
    expect(app.mount).toHaveBeenCalledOnce();
    expect(app.unmount).not.toHaveBeenCalled();
    invalidated.mock.calls[0][0]();
    expect(app.unmount).toHaveBeenCalledOnce();
    expect(host.isConnected).toBe(false);
  });

  it('上下文在异步创建期间失效时释放 Shadow UI，不挂载迟到的组件', async () => {
    const fixture = shadowUi();
    const context = {isInvalid: false};
    let finish!: (ui: unknown) => void;
    mocks.createShadowRootUi.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const pending = createVueShadowUi(context as never, {
      name: 'expired-ui', hostId: 'expired-host', component: {name: 'Expired'},
    });
    context.isInvalid = true;
    finish(fixture.ui);

    await expect(pending).rejects.toMatchObject({name: 'AbortError'});
    expect(fixture.ui.remove).toHaveBeenCalledOnce();
    expect(fixture.ui.mount).not.toHaveBeenCalled();
    expect(mocks.createApp).not.toHaveBeenCalled();
  });

  it('已失效的上下文不创建 Shadow UI', async () => {
    await expect(createVueShadowUi({isInvalid: true} as never, {
      name: 'expired-ui', hostId: 'expired-host', component: {},
    })).rejects.toMatchObject({name: 'AbortError'});
    expect(mocks.createShadowRootUi).not.toHaveBeenCalled();
  });

  it('使用安全默认值挂载，并在 WXT 移除时卸载 Vue', async () => {
    const fixture = shadowUi();
    const instance = {kind: 'component'};
    const app = {use: vi.fn(), mount: vi.fn(() => instance), unmount: vi.fn()};
    mocks.createApp.mockReturnValue(app);
    mocks.createShadowRootUi.mockResolvedValue(fixture.ui);
    const component = {name: 'Fixture'};

    const result = await createVueShadowUi({} as never, {
      name: 'fixture-ui',
      hostId: 'fixture-host',
      component,
      css: '.fr-fixture-panel{font-size:14px}',
    });

    const [, options] = mocks.createShadowRootUi.mock.calls[0];
    expect(options).toEqual(expect.objectContaining({
      name: 'fixture-ui',
      position: 'overlay',
      alignment: 'top-left',
      zIndex: 2_147_483_647,
      mode: 'open',
      inheritStyles: false,
      isolateEvents: ['keydown', 'keyup', 'keypress'],
    }));
    expect(options.css).toContain(':host');
    expect(options.css).toContain('--fr-color-brand: #ef4776;');
    expect(options.css).toContain('--fr-duration-instant: 120ms;');
    expect(options.css).toContain('.fr-fixture-panel{font-size:14px}');

    const container = {nodeType: 1};
    const mounted = options.onMount(container);
    const {createUiI18nPlugin} = await import('@/src/ui/i18n');
    expect(createUiI18nPlugin).toHaveBeenCalledWith({shared: true});
    expect(mocks.createApp).toHaveBeenCalledWith(component, {});
    expect(app.mount).toHaveBeenCalledWith(container);
    expect(mounted).toEqual({app, instance});
    options.onRemove(mounted);
    options.onRemove(undefined);
    expect(app.unmount).toHaveBeenCalledOnce();

    expect(result).toBe(fixture.ui);
    expect(fixture.host.id).toBe('fixture-host');
    expect(fixture.attributes.get('data-fluent-read-ui')).toBe('fixture-ui');
    expect(fixture.ui.mount).toHaveBeenCalledOnce();
  });

  it('透传 props、层级和关闭模式', async () => {
    const fixture = shadowUi();
    const app = {use: vi.fn(), mount: vi.fn(() => null), unmount: vi.fn()};
    mocks.createApp.mockReturnValue(app);
    mocks.createShadowRootUi.mockResolvedValue(fixture.ui);
    const props = {label: '测试'};

    await createVueShadowUi({} as never, {
      name: 'closed-ui',
      hostId: 'closed-host',
      component: {name: 'ClosedFixture'},
      props,
      zIndex: 99,
      mode: 'closed',
    });

    const [, options] = mocks.createShadowRootUi.mock.calls[0];
    options.onMount({});
    expect(options).toEqual(expect.objectContaining({zIndex: 99, mode: 'closed'}));
    expect(options.css).toContain('position:relative!important;');
    expect(options.css).toContain('z-index:99!important;');
    expect(mocks.createApp).toHaveBeenCalledWith({name: 'ClosedFixture'}, props);

    await createVueShadowUi({} as never, {
      name: 'static-host-ui',
      hostId: 'static-host',
      component: {name: 'StaticHostFixture'},
      zIndex: 123,
      hostPosition: 'static',
    });
    const [, staticOptions] = mocks.createShadowRootUi.mock.calls[1];
    expect(staticOptions.css).toContain('position:static!important;');
    expect(staticOptions.css).not.toContain('z-index:123!important;');
  });

  it('保留 WXT 创建失败，让 feature 运行时决定如何降级', async () => {
    mocks.createShadowRootUi.mockRejectedValue(new Error('shadow unavailable'));

    await expect(createVueShadowUi({} as never, {
      name: 'failed-ui',
      hostId: 'failed-host',
      component: {name: 'FailedFixture'},
    })).rejects.toThrow('shadow unavailable');
  });

  it('把本次自有挂载容器交给 configureApp，并在配置完成后挂载同一 Vue app', async () => {
    const fixture = shadowUi();
    const instance = {kind: 'owned-component'};
    const app = {use: vi.fn(), mount: vi.fn(() => instance), unmount: vi.fn()};
    const configureApp = vi.fn();
    mocks.createApp.mockReturnValue(app);
    mocks.createShadowRootUi.mockResolvedValue(fixture.ui);

    await createVueShadowUi({} as never, {
      name: 'owned-configured-ui', hostId: 'owned-configured-host', component: {name: 'OwnedFixture'},
      configureApp,
    });

    const [, options] = mocks.createShadowRootUi.mock.calls[0];
    const {document} = parseHTML('<div id="owned-ui-container"></div>');
    const exactContainer = document.querySelector<HTMLElement>('#owned-ui-container')!;
    const mounted = options.onMount(exactContainer);
    expect(configureApp).toHaveBeenCalledOnce();
    expect(configureApp).toHaveBeenCalledWith(app, exactContainer);
    expect(configureApp.mock.calls[0][1]).toBe(exactContainer);
    expect(configureApp.mock.invocationCallOrder[0]).toBeLessThan(app.mount.mock.invocationCallOrder[0]);
    expect(app.mount).toHaveBeenCalledWith(exactContainer);
    expect(app.use).not.toHaveBeenCalled();
    expect(mounted).toEqual({app, instance});
    options.onRemove(mounted);
    expect(app.unmount).toHaveBeenCalledOnce();
  });

  it('在支持 constructable CSSStyleSheet 时复用单一共享令牌样式表，并在 shadow 缺少 adoptedStyleSheets 时优雅降级', async () => {
    const replaceSyncSpy = vi.fn();
    class FakeCSSStyleSheet {
      cssText = '';
      replaceSync(text: string) {
        this.cssText = text;
        replaceSyncSpy(text);
      }
    }
    vi.stubGlobal('CSSStyleSheet', FakeCSSStyleSheet);
    const existingSheet = new FakeCSSStyleSheet();
    const shadowA = {adoptedStyleSheets: [existingSheet]};
    const shadowB = {adoptedStyleSheets: [] as FakeCSSStyleSheet[]};
    const fixtureA = {...shadowUi(), shadow: shadowA};
    const fixtureB = {...shadowUi(), shadow: shadowB};
    mocks.createShadowRootUi
      .mockResolvedValueOnce({...fixtureA.ui, shadow: shadowA})
      .mockResolvedValueOnce({...fixtureB.ui, shadow: shadowB});

    await createVueShadowUi({} as never, {
      name: 'sheet-a', hostId: 'sheet-a', component: {}, css: '.a{color:red}',
    });
    await createVueShadowUi({} as never, {
      name: 'sheet-b', hostId: 'sheet-b', component: {}, viewport: true,
    });

    // 共享令牌表仅构造并解析一次，并按引用在多个 ShadowRoot 间复用
    expect(replaceSyncSpy).toHaveBeenCalledTimes(1);
    expect(replaceSyncSpy.mock.calls[0][0]).toContain('--fr-color-brand: #ef4776;');
    expect(replaceSyncSpy.mock.calls[0][0]).toContain('@layer fr-t');
    expect(shadowA.adoptedStyleSheets).toHaveLength(2);
    expect(shadowB.adoptedStyleSheets).toHaveLength(1);
    expect(shadowA.adoptedStyleSheets[0]).toBe(shadowB.adoptedStyleSheets[0]);
    expect(shadowA.adoptedStyleSheets[1]).toBe(existingSheet);

    // 不再把 5KB shadow-tokens.css 重复拼接到每个 ShadowRoot 的内联 css 中
    const [, optionsA] = mocks.createShadowRootUi.mock.calls[0];
    const [, optionsB] = mocks.createShadowRootUi.mock.calls[1];
    expect(optionsA.css).not.toContain('--fr-color-brand: #ef4776;');
    expect(optionsA.css).toContain('.a{color:red}');
    expect(optionsB.css).not.toContain('--fr-color-brand: #ef4776;');
    expect(optionsB.css).toContain('position:fixed!important;');

    // 当全局存在 CSSStyleSheet 但 shadow 缺少 adoptedStyleSheets 时，降级为追加 <style> 注入（保持在 WXT @layer fr-f,fr-t 声明之后）
    const {document} = parseHTML('<html><head></head><body></body></html>');
    vi.stubGlobal('document', document);
    const existingWxtStyle = document.createElement('style');
    existingWxtStyle.textContent = '@layer fr-f,fr-t;@layer fr-f{}';
    const fallbackShadow = document.createElement('div');
    fallbackShadow.append(existingWxtStyle);
    const appendSpy = vi.spyOn(fallbackShadow, 'append');
    mocks.createShadowRootUi
      .mockResolvedValueOnce({...shadowUi().ui, shadow: fallbackShadow})
      .mockResolvedValueOnce({...shadowUi().ui, shadow: undefined});
    await createVueShadowUi({} as never, {name: 'fallback-style', hostId: 'fallback-style', component: {}});
    expect(appendSpy).toHaveBeenCalledOnce();
    expect(fallbackShadow.children).toHaveLength(2);
    expect(fallbackShadow.children[0]).toBe(existingWxtStyle);
    expect(fallbackShadow.children[1].textContent).toContain('@layer fr-t{');
    expect(fallbackShadow.children[1].textContent).toContain('--fr-color-brand: #ef4776;');
    await createVueShadowUi({} as never, {name: 'no-shadow', hostId: 'no-shadow', component: {}});

    // adoptedStyleSheets 写入抛错时重置共享表并优雅降级为追加 <style>，仍成功挂载
    const throwingShadow = document.createElement('div');
    Object.defineProperty(throwingShadow, 'adoptedStyleSheets', {
      configurable: true,
      get: () => [],
      set: () => { throw new TypeError('read-only adoptedStyleSheets'); },
    });
    const throwingFixture = shadowUi();
    mocks.createShadowRootUi.mockResolvedValueOnce({...throwingFixture.ui, shadow: throwingShadow});
    await createVueShadowUi({} as never, {name: 'throw-adopt', hostId: 'throw-adopt', component: {}});
    expect(throwingFixture.ui.mount).toHaveBeenCalledOnce();
    expect(throwingShadow.lastElementChild?.textContent).toContain('@layer fr-t{');

    // attachSharedTokensSheet 最终降级也抛错时，必须在 try/catch 中清理 ui.remove() 再抛出
    const brokenShadow = {
      append: () => { throw new Error('shadow append failed'); },
    };
    const brokenFixture = shadowUi();
    mocks.createShadowRootUi.mockResolvedValueOnce({...brokenFixture.ui, shadow: brokenShadow});
    await expect(createVueShadowUi({} as never, {name: 'broken-shadow', hostId: 'broken-shadow', component: {}}))
      .rejects.toThrow('shadow append failed');
    expect(brokenFixture.ui.remove).toHaveBeenCalledOnce();
  });

  it('在宿主页根元素存在 CSS zoom 时对 Shadow Host 施加反缩放补偿，并在 resize 与根节点属性变化时动态同步与卸载清理', async () => {
    const {window, document} = parseHTML('<html><head></head><body></body></html>');
    const visualViewport = new window.EventTarget();
    let currentZoom: string = '0.9';
    let useCurrentCssZoom = true;
    Object.defineProperty(document.documentElement, 'currentCSSZoom', {
      configurable: true,
      get: () => (useCurrentCssZoom ? Number(currentZoom) : undefined),
    });
    Object.assign(window, {
      visualViewport,
      getComputedStyle: vi.fn(() => ({zoom: currentZoom})),
    });
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);

    const actual = await vi.importActual<typeof import('wxt/utils/content-script-ui/shadow-root')>('wxt/utils/content-script-ui/shadow-root');
    mocks.createShadowRootUi.mockImplementation(actual.createShadowRootUi);
    const app = {use: vi.fn(), mount: vi.fn(() => ({})), unmount: vi.fn()};
    mocks.createApp.mockReturnValue(app);
    let invalidate!: () => void;
    const ctx = {isInvalid: false, onInvalidated: (callback: () => void) => { invalidate = callback; }};

    const ui = await createVueShadowUi(ctx as never, {
      name: 'zoomed-floating-ball',
      hostId: 'zoomed-floating-ball',
      component: {},
    });

    const host = ui.shadowHost;
    // 基础样式通过 :host 层级消费 --fr-host-zoom，覆盖 WXT unlayered all:initial !important
    const [, options] = mocks.createShadowRootUi.mock.calls[0];
    expect(options.css).toContain('zoom:var(--fr-host-zoom,1)!important');

    // 初始 root zoom: 0.9（例如 hachi.im >= 801px）-> 反缩放 1 / 0.9
    const expectedInverse09 = String(1 / 0.9);
    expect(host.style.getPropertyValue('--fr-host-zoom')).toBe(expectedInverse09);
    expect(host.style.getPropertyValue('zoom')).toBe(expectedInverse09);

    const setPropertySpy = vi.spyOn(host.style, 'setProperty');

    // 窗口缩窄越过媒体查询阈值（例如 800px），zoom 恢复为 1 -> 清除补偿
    currentZoom = '1';
    window.dispatchEvent(new window.Event('resize'));
    expect(host.style.getPropertyValue('--fr-host-zoom') || '').toBe('');
    expect(host.style.getPropertyValue('zoom') || '').toBe('');

    // 相同 zoom 重复触发 resize 不重复写入
    window.dispatchEvent(new window.Event('resize'));
    expect(host.style.getPropertyValue('zoom') || '').toBe('');

    // visualViewport resize 再次触发媒体查询（例如拉回 982px，zoom 1.25 / 125% via computedStyle）
    useCurrentCssZoom = false;
    currentZoom = '125%';
    visualViewport.dispatchEvent(new window.Event('resize'));
    expect(setPropertySpy).toHaveBeenCalledWith('--fr-host-zoom', '0.8', 'important');
    expect(setPropertySpy).toHaveBeenCalledWith('zoom', '0.8', 'important');
    expect(host.style.getPropertyValue('--fr-host-zoom')).toBe('0.8');
    expect(host.style.getPropertyValue('zoom')).toBe('0.8');

    // documentElement style/class 变化触发 MutationObserver 动态重算
    currentZoom = '90%';
    document.documentElement.classList.add('compact-zoom');
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(host.style.getPropertyValue('zoom')).toBe(expectedInverse09);

    // 失效/卸载时移除补偿样式并彻底断开 resize 监听与 MutationObserver
    invalidate();
    expect(host.style.getPropertyValue('--fr-host-zoom') || '').toBe('');
    expect(host.style.getPropertyValue('zoom') || '').toBe('');

    currentZoom = '1.25';
    window.dispatchEvent(new window.Event('resize'));
    visualViewport.dispatchEvent(new window.Event('resize'));
    document.documentElement.setAttribute('style', 'zoom: 1.25');
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(host.style.getPropertyValue('--fr-host-zoom') || '').toBe('');
    expect(host.style.getPropertyValue('zoom') || '').toBe('');
  });

  it('在缺少 defaultView 或 MutationObserver 的受限环境下安全降级而不抛错', async () => {
    const styles = new Map<string, string>();
    const hostWithStyle = {
      id: '',
      ownerDocument: {defaultView: null},
      style: {
        setProperty: vi.fn((k: string, v: string) => styles.set(k, v)),
        removeProperty: vi.fn((k: string) => styles.delete(k)),
      },
      setAttribute: vi.fn(),
    };
    const app = {use: vi.fn(), mount: vi.fn(() => ({})), unmount: vi.fn()};
    mocks.createApp.mockReturnValue(app);
    mocks.createShadowRootUi.mockResolvedValueOnce({
      shadowHost: hostWithStyle,
      mount: vi.fn(),
      remove: vi.fn(),
    });
    await createVueShadowUi({} as never, {name: 'no-view-ui', hostId: 'no-view-host', component: {}});
    const [, optionsNoView] = mocks.createShadowRootUi.mock.calls[0];
    const mountedNoView = optionsNoView.onMount({});
    expect(hostWithStyle.style.setProperty).not.toHaveBeenCalled();
    optionsNoView.onRemove(mountedNoView);

    // 有 view 但无 MutationObserver（且无 visualViewport）时仅挂载 resize 监听并正常补偿和清理
    const {window, document} = parseHTML('<html><head></head><body></body></html>');
    Object.assign(window, {
      MutationObserver: undefined,
      getComputedStyle: vi.fn(() => ({zoom: '0.8'})),
    });
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    const actual = await vi.importActual<typeof import('wxt/utils/content-script-ui/shadow-root')>('wxt/utils/content-script-ui/shadow-root');
    mocks.createShadowRootUi.mockImplementation(actual.createShadowRootUi);
    const ui = await createVueShadowUi({isInvalid: false, onInvalidated: vi.fn()} as never, {
      name: 'no-mo-ui', hostId: 'no-mo-host', component: {},
    });
    expect(ui.shadowHost.style.getPropertyValue('zoom')).toBe('1.25');
    ui.remove();
    expect(ui.shadowHost.style.getPropertyValue('zoom') || '').toBe('');

    // view.document 缺少 documentElement 时跳过 MutationObserver 且不抛错
    const addEventListener = vi.fn();
    const removeEventListener = vi.fn();
    const hostNoRoot = {
      id: '',
      ownerDocument: {defaultView: {document: {}, addEventListener, removeEventListener, MutationObserver: vi.fn()}},
      style: {setProperty: vi.fn(), removeProperty: vi.fn()},
      setAttribute: vi.fn(),
    };
    mocks.createShadowRootUi.mockResolvedValueOnce({shadowHost: hostNoRoot, mount: vi.fn(), remove: vi.fn()});
    await createVueShadowUi({} as never, {name: 'no-root-ui', hostId: 'no-root-host', component: {}});
    const [, optionsNoRoot] = mocks.createShadowRootUi.mock.calls.at(-1)!;
    const mountedNoRoot = optionsNoRoot.onMount({});
    expect(addEventListener).toHaveBeenCalledWith('resize', expect.any(Function));
    optionsNoRoot.onRemove(mountedNoRoot);
    expect(removeEventListener).toHaveBeenCalledWith('resize', expect.any(Function));
  });

  it('同文档多个 Shadow UI 共享单一 MutationObserver 与 resize 监听，仅在末个宿主卸载时清理且支持幂等移除', async () => {
    const {window, document} = parseHTML('<html><head></head><body></body></html>');
    const observeSpy = vi.fn();
    const disconnectSpy = vi.fn();
    const createdObservers: Array<() => void> = [];
    class MockMutationObserver {
      constructor(callback: () => void) { createdObservers.push(callback); }
      observe = observeSpy;
      disconnect = disconnectSpy;
    }
    let zoom = '1';
    const origAdd = window.addEventListener.bind(window);
    const origRemove = window.removeEventListener.bind(window);
    const addResizeCalls: string[] = [];
    const removeResizeCalls: string[] = [];
    const view = Object.assign(Object.create(window), {
      document,
      visualViewport: undefined,
      getComputedStyle: vi.fn(() => ({zoom})),
      addEventListener: (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
        if (type === 'resize') addResizeCalls.push(type);
        origAdd(type, listener, options);
      },
      removeEventListener: (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
        if (type === 'resize') removeResizeCalls.push(type);
        origRemove(type, listener, options);
      },
    });
    Object.defineProperty(view, 'MutationObserver', {configurable: true, value: MockMutationObserver});
    Object.defineProperty(document, 'defaultView', {configurable: true, value: view});
    vi.stubGlobal('window', view);
    vi.stubGlobal('document', document);
    const actual = await vi.importActual<typeof import('wxt/utils/content-script-ui/shadow-root')>('wxt/utils/content-script-ui/shadow-root');
    mocks.createShadowRootUi.mockImplementation(actual.createShadowRootUi);
    const appFactory = () => ({use: vi.fn(), mount: vi.fn(() => ({})), unmount: vi.fn()});
    mocks.createApp.mockImplementation(appFactory);

    const ui1 = await createVueShadowUi({isInvalid: false, onInvalidated: vi.fn()} as never, {
      name: 'shared-zoom-1', hostId: 'shared-zoom-1', component: {},
    });
    const ui2 = await createVueShadowUi({isInvalid: false, onInvalidated: vi.fn()} as never, {
      name: 'shared-zoom-2', hostId: 'shared-zoom-2', component: {},
    });

    expect(createdObservers).toHaveLength(1);
    expect(observeSpy).toHaveBeenCalledOnce();
    expect(addResizeCalls).toHaveLength(1);

    zoom = '1.25';
    createdObservers[0]!();
    expect(ui1.shadowHost.style.getPropertyValue('zoom')).toBe('0.8');
    expect(ui2.shadowHost.style.getPropertyValue('zoom')).toBe('0.8');

    // Removing first host keeps shared observer active for second host; duplicate remove is idempotent
    ui1.remove();
    ui1.remove();
    expect(ui1.shadowHost.style.getPropertyValue('zoom') || '').toBe('');
    expect(disconnectSpy).not.toHaveBeenCalled();
    expect(removeResizeCalls).toHaveLength(0);

    zoom = '0.8';
    createdObservers[0]!();
    expect(ui2.shadowHost.style.getPropertyValue('zoom')).toBe('1.25');

    // Removing last host disconnects observer and removes resize listener
    ui2.remove();
    expect(disconnectSpy).toHaveBeenCalledOnce();
    expect(removeResizeCalls).toHaveLength(1);

    // Remounting after full teardown creates a fresh shared observer
    await createVueShadowUi({isInvalid: false, onInvalidated: vi.fn()} as never, {
      name: 'shared-zoom-3', hostId: 'shared-zoom-3', component: {},
    });
    expect(createdObservers).toHaveLength(2);
  });

  it('supports updating, clearing, and omitting Shadow UI defaults safely', async () => {
    const fixture = shadowUi();
    const app = {use: vi.fn(), mount: vi.fn(() => ({})), unmount: vi.fn()};
    mocks.createApp.mockReturnValue(app);
    mocks.createShadowRootUi.mockResolvedValue(fixture.ui);

    // Restore defaults for any subsequent tests in the same worker
    try {
      configureShadowUiDefaults({sharedTokensCss: '', defaultConfigureApp: undefined});
      await createVueShadowUi({} as never, {name: 'no-defaults', hostId: 'no-defaults', component: {}});
      const [, optionsCleared] = mocks.createShadowRootUi.mock.calls.at(-1)!;
      optionsCleared.onMount({});
      expect(optionsCleared.css).not.toContain('@layer fr-t{');
      expect(app.use).not.toHaveBeenCalled();

      // Update CSS to non-empty value and confirm identical updates are idempotent while changed updates rebuild the layer
      configureShadowUiDefaults({sharedTokensCss: ':host{--fr-test:1}'});
      configureShadowUiDefaults({sharedTokensCss: ':host{--fr-test:1}'});
      configureShadowUiDefaults({});
      mocks.createShadowRootUi.mockResolvedValueOnce({...shadowUi().ui});
      await createVueShadowUi({} as never, {name: 'custom-tokens', hostId: 'custom-tokens', component: {}});
      expect(mocks.createShadowRootUi.mock.calls.at(-1)![1].css).toContain('@layer fr-t{:host{--fr-test:1}}');
    } finally {
      const [{createUiI18nPlugin}, {default: shadowTokensCss}] = await Promise.all([
        import('@/src/ui/i18n'),
        import('@/src/ui/styles/shadow-tokens.css?inline'),
      ]);
      configureShadowUiDefaults({
        sharedTokensCss: shadowTokensCss,
        defaultConfigureApp: (target) => { target.use(createUiI18nPlugin({shared: true})); },
      });
    }
  });

  it('在异步分块注册 __FLUENTREAD_LAZY_CSS__ 时向活跃 ShadowRoot 热追加样式、避免重复并卸载退订', async () => {
    class FakeCSSStyleSheet {
      cssText = '';
      replaceSync(text: string) { this.cssText = text; }
    }
    vi.stubGlobal('CSSStyleSheet', FakeCSSStyleSheet);
    const {document} = parseHTML('<html><head></head><body></body></html>');
    vi.stubGlobal('document', document);

    const globals = globalThis as unknown as {
      __FLUENTREAD_LAZY_CSS__?: Map<string, string>;
      __FLUENTREAD_LAZY_CSS_CACHE__?: Map<string, unknown>;
      __FLUENTREAD_LAZY_CSS_LISTENERS__?: Set<(...args: unknown[]) => void>;
    };
    const prevMap = globals.__FLUENTREAD_LAZY_CSS__;
    const prevCache = globals.__FLUENTREAD_LAZY_CSS_CACHE__;
    const prevListeners = globals.__FLUENTREAD_LAZY_CSS_LISTENERS__;
    delete globals.__FLUENTREAD_LAZY_CSS__;
    delete globals.__FLUENTREAD_LAZY_CSS_CACHE__;
    delete globals.__FLUENTREAD_LAZY_CSS_LISTENERS__;
    try {
      const app = {use: vi.fn(), mount: vi.fn(() => ({})), unmount: vi.fn()};
      mocks.createApp.mockReturnValue(app);

      // 预注册一条样式用于验证建根后去重
      const initialMap = new Map<string, string>([['Preloaded.css', ':root{--fr-pre:1}']]);
      globals.__FLUENTREAD_LAZY_CSS__ = initialMap;

      const shadowA = {adoptedStyleSheets: [] as FakeCSSStyleSheet[]};
      const fixtureA = shadowUi();
      mocks.createShadowRootUi.mockResolvedValueOnce({...fixtureA.ui, shadow: shadowA});
      await createVueShadowUi({} as never, {name: 'lazy-a', hostId: 'lazy-a', component: {}});
      const [, optsA] = mocks.createShadowRootUi.mock.calls.at(-1)!;
      const mountedA = optsA.onMount({});

      // 降级 <style> 模式下验证初始键不重复、新增键动态追加
      const fallbackShadow = document.createElement('div');
      const fixtureB = shadowUi();
      mocks.createShadowRootUi.mockResolvedValueOnce({...fixtureB.ui, shadow: fallbackShadow});
      await createVueShadowUi({} as never, {name: 'lazy-b', hostId: 'lazy-b', component: {}});
      const [, optsB] = mocks.createShadowRootUi.mock.calls.at(-1)!;
      const mountedB = optsB.onMount({});
      expect(fallbackShadow.querySelectorAll('style[data-fr-lazy-css]')).toHaveLength(0);

      // 模拟异步 chunk 执行 .set(...)，并验证异常监听不影响其他宿主
      const liveListeners = (globalThis as unknown as {__FLUENTREAD_LAZY_CSS_LISTENERS__?: Set<() => void>}).__FLUENTREAD_LAZY_CSS_LISTENERS__;
      liveListeners?.add(() => { throw new Error('broken listener'); });
      globals.__FLUENTREAD_LAZY_CSS__!.set('FloatingBall-new.css', ':root{color:hotpink}');
      globals.__FLUENTREAD_LAZY_CSS__!.set('FloatingBall-new.css', ':root{color:hotpink}');
      globals.__FLUENTREAD_LAZY_CSS__!.set('Empty.css', '');
      // 验证 @property 与 @font-face 会拆入 documentCss 并追加到 document（跨 ShadowRoot 去重），不会污染共享缓存
      globals.__FLUENTREAD_LAZY_CSS__!.set(
        'AtRules.css',
        '@property --fr-angle { syntax: "<angle>"; inherits: false; initial-value: 0deg; }\n@font-face { font-family: "FrLazy"; src: local("Arial"); }\n:root{--fr-lazy-color:rebeccapurple}',
      );
      const cachedAtRules = globals.__FLUENTREAD_LAZY_CSS_CACHE__!.get('AtRules.css') as {
        shadowCss: string;
        documentCss?: string;
        sheet: FakeCSSStyleSheet | null;
      };
      expect(cachedAtRules.documentCss).toContain('@property --fr-angle');
      expect(cachedAtRules.documentCss).toContain('@font-face');
      expect(cachedAtRules.shadowCss).toBe(':host{--fr-lazy-color:rebeccapurple}');
      expect(cachedAtRules.sheet?.cssText).toBe(':host{--fr-lazy-color:rebeccapurple}');
      const docStyles = document.head.querySelectorAll('style[data-fr-lazy-doc-css="AtRules.css"]');
      expect(docStyles).toHaveLength(1);
      expect(docStyles[0].textContent).toContain('@property --fr-angle');
      expect(docStyles[0].textContent).toContain('@font-face');
      expect(fallbackShadow.querySelector('style[data-fr-lazy-css="AtRules.css"]')?.textContent).toBe(':host{--fr-lazy-color:rebeccapurple}');

      // 仅含 @property 的样式只注入 documentCss，不在降级 ShadowRoot 中创建空 <style>
      globals.__FLUENTREAD_LAZY_CSS__!.set(
        'DocOnly.css',
        '@property --fr-only-doc { syntax: "<number>"; inherits: false; initial-value: 1; }',
      );
      expect(document.head.querySelectorAll('style[data-fr-lazy-doc-css="DocOnly.css"]')).toHaveLength(1);
      expect(fallbackShadow.querySelector('style[data-fr-lazy-css="DocOnly.css"]')).toBeNull();

      // 若缓存中已有缺少 documentCss 的旧条目，刷新并重新写入拆分后的 documentCss
      globals.__FLUENTREAD_LAZY_CSS_CACHE__!.set('StaleCache.css', {
        raw: '@property --fr-stale { syntax: "*"; inherits: false; }.x{color:red}',
        ctor: FakeCSSStyleSheet,
        sheet: null,
        shadowCss: '@property --fr-stale { syntax: "*"; inherits: false; }.x{color:red}',
      });
      globals.__FLUENTREAD_LAZY_CSS__!.set(
        'StaleCache.css',
        '@property --fr-stale { syntax: "*"; inherits: false; }.x{color:red}',
      );
      expect((globals.__FLUENTREAD_LAZY_CSS_CACHE__!.get('StaleCache.css') as {documentCss?: string}).documentCss).toContain('@property --fr-stale');

      // 无 document.head 时仍可安全跳过不抛错，且无 querySelector 时仍可追加
      const prevHead = Object.getOwnPropertyDescriptor(document, 'head');
      const prevDocEl = Object.getOwnPropertyDescriptor(document, 'documentElement');
      try {
        Object.defineProperty(document, 'head', {configurable: true, value: null});
        Object.defineProperty(document, 'documentElement', {configurable: true, value: null});
        globals.__FLUENTREAD_LAZY_CSS__!.set('NoHead.css', '@property --fr-nh { syntax: "*"; inherits: false; }');
        const noQueryHead = {append: vi.fn()};
        Object.defineProperty(document, 'head', {configurable: true, value: noQueryHead});
        globals.__FLUENTREAD_LAZY_CSS__!.set('NoQueryHead.css', '@property --fr-nq { syntax: "*"; inherits: false; }');
        expect(noQueryHead.append).toHaveBeenCalledTimes(2);
      } finally {
        if (prevHead) Object.defineProperty(document, 'head', prevHead);
        if (prevDocEl) Object.defineProperty(document, 'documentElement', prevDocEl);
      }

      expect(shadowA.adoptedStyleSheets.some((s) => s.cssText.includes(':host{--fr-pre:1}'))).toBe(true);
      const appendedA = shadowA.adoptedStyleSheets.filter((s) => s.cssText.includes('hotpink'));
      expect(appendedA).toHaveLength(1);
      expect(appendedA[0].cssText).toBe(':host{color:hotpink}');

      const appendedB = fallbackShadow.querySelectorAll('style[data-fr-lazy-css="FloatingBall-new.css"]');
      expect(appendedB).toHaveLength(1);
      expect(appendedB[0].textContent).toBe(':host{color:hotpink}');

      // 卸载后退订，不再向已移除宿主追加后续分块样式
      optsA.onRemove(mountedA);
      optsB.onRemove(mountedB);
      globals.__FLUENTREAD_LAZY_CSS__!.set('AfterRemove.css', '.late{display:block}');
      expect(shadowA.adoptedStyleSheets.some((s) => s.cssText.includes('.late'))).toBe(false);
      expect(fallbackShadow.querySelector('style[data-fr-lazy-css="AfterRemove.css"]')).toBeNull();
    } finally {
      if (prevMap === undefined) delete globals.__FLUENTREAD_LAZY_CSS__; else globals.__FLUENTREAD_LAZY_CSS__ = prevMap;
      if (prevCache === undefined) delete globals.__FLUENTREAD_LAZY_CSS_CACHE__; else globals.__FLUENTREAD_LAZY_CSS_CACHE__ = prevCache;
      if (prevListeners === undefined) delete globals.__FLUENTREAD_LAZY_CSS_LISTENERS__; else globals.__FLUENTREAD_LAZY_CSS_LISTENERS__ = prevListeners;
    }
  });
});
