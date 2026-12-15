import {beforeEach, describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';

const m = vi.hoisted(() => ({
  config: {} as any,
  configReady: Promise.resolve() as Promise<void>,
  unsubscribe: vi.fn(),
  subscribe: vi.fn(),
  connect: vi.fn(),
  onConnect: vi.fn(),
  offConnect: vi.fn(),
  removed: vi.fn(),
  offRemoved: vi.fn(),
  updated: vi.fn(),
  offUpdated: vi.fn(),
  handlerFactory: vi.fn(),
  handler: {connect: vi.fn(), cancelAll: vi.fn(), cancelTab: vi.fn()},
  runtimeFactory: vi.fn(),
  record: vi.fn(),
  shadow: vi.fn(),
  extension: {inIncognitoContext: false},
}));

vi.mock('webextension-polyfill', () => ({
  default: {
    extension: m.extension,
    runtime: {
      id: 'ext',
      getURL: (path: string) => `chrome-extension://ext/${path}`,
      connect: m.connect,
      onConnect: {addListener: m.onConnect, removeListener: m.offConnect},
      sendMessage: vi.fn(async () => ({success: true})),
    },
    tabs: {
      onRemoved: {addListener: m.removed, removeListener: m.offRemoved},
      onUpdated: {addListener: m.updated, removeListener: m.offUpdated},
    },
  },
}));
vi.mock('@/src/services/config/store', () => ({
  config: m.config,
  get configReady() { return m.configReady; },
  subscribeConfig: m.subscribe,
  requestConfigPatch: vi.fn(),
}));
vi.mock('@/src/features/writing-assistant/background', () => ({createWritingHandler: m.handlerFactory}));
vi.mock('@/src/services/writing/runtime', () => ({createWritingRuntime: m.runtimeFactory}));
vi.mock('@/src/platform/storage/modelUsageRepository', () => ({getModelUsageRepository: () => ({captureGeneration: () => 3, recordMany: m.record})}));
vi.mock('@/src/platform/shadow-ui/vue', () => ({createVueShadowUi: m.shadow}));
vi.mock('@/src/features/writing-assistant/ui/WritingSurface.vue', () => ({default: {}}));

import {Config} from '@/src/core/config/model';
import {streamWriting} from '@/src/features/writing-assistant/client';
import {
  mountWritingAssistant,
  unmountWritingAssistant,
  isWritingAssistantMounted,
  openWritingAssistantForActiveEditor,
  releaseGenericWritingAssistant,
  isWritingAssistantActiveOnGenericPage,
} from '@/src/features/writing-assistant/content';
import {
  clearPendingWritingOpenTarget,
  recordFocusedWritingEditor,
  notifyGenericWritingClosed,
  registerWritingOpenHandler,
  registerWritingPanelController,
} from '@/src/features/writing-assistant/shortcutRuntime';
import {installWritingBackgroundRuntime} from '@/src/app/background/writingRuntime';
import {buildDefaultCommandCatalog} from '@/src/features/command-palette/core';

const request = {
  type: 'fluentReadWriting',
  action: 'run',
  requestId: 'write',
  intent: 'reply',
  instruction: '',
  draft: 'Draft',
  context: '',
  language: 'en',
  tone: 'auto',
} as const;

function event() {
  const listeners = new Set<Function>();
  return {
    addListener: (fn: Function) => listeners.add(fn),
    removeListener: (fn: Function) => listeners.delete(fn),
    fire: (arg?: unknown) => [...listeners].forEach(fn => fn(arg)),
    listeners,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  m.extension.inIncognitoContext = false;
  m.configReady = Promise.resolve();
  Object.assign(m.config, new Config());
  m.subscribe.mockReturnValue(m.unsubscribe);
  m.handlerFactory.mockReturnValue(m.handler);
  m.record.mockResolvedValue(undefined);
  unmountWritingAssistant();
  registerWritingOpenHandler(null);
  registerWritingPanelController(null);
  recordFocusedWritingEditor(null);
  clearPendingWritingOpenTarget();
});

describe('Writing client cleanup', () => {
  function setup() {
    const port = {onMessage: event(), onDisconnect: event(), disconnect: vi.fn(), postMessage: vi.fn()};
    m.connect.mockReturnValue(port);
    const handlers = {progress: vi.fn(), result: vi.fn()};
    return {port, handlers};
  }
  it('isolates request ids, streams progress, closes results and ignores late events', () => {
    const {port, handlers} = setup();
    const cancel = streamWriting(request as any, handlers);
    port.onMessage.fire({requestId: 'other', type: 'progress'}); expect(handlers.progress).not.toHaveBeenCalled();
    port.onMessage.fire({requestId: 'write', type: 'unknown'}); expect(handlers.progress).not.toHaveBeenCalled();
    port.onMessage.fire({requestId: 'write', type: 'progress', progress: {kind: 'text', text: 'D'}}); expect(handlers.progress).toHaveBeenCalledOnce();
    port.onMessage.fire({requestId: 'write', type: 'result', response: {success: true, text: 'Draft'}}); expect(handlers.result).toHaveBeenCalledOnce();
    cancel(); cancel(); expect(port.disconnect).toHaveBeenCalledOnce(); expect(port.onMessage.listeners.size).toBe(0);
  });
  it('cancels without reporting an error and handles disconnect with network errorCode or failed post', () => {
    const first = setup(); const cancel = streamWriting(request as any, first.handlers);
    const old = [...first.port.onDisconnect.listeners][0]; const message = [...first.port.onMessage.listeners][0];
    cancel(); old(); message({requestId: 'write'}); expect(first.handlers.result).not.toHaveBeenCalled();
    const second = setup(); second.port.disconnect.mockImplementation(() => { throw new Error('closed'); });
    streamWriting(request as any, second.handlers); second.port.onDisconnect.fire();
    expect(second.handlers.result).toHaveBeenCalledWith(expect.objectContaining({success: false, errorCode: 'network'}));
    const third = setup(); third.port.postMessage.mockImplementation(() => { throw new Error('failed'); });
    streamWriting(request as any, third.handlers); expect(third.handlers.result).toHaveBeenCalledOnce();
  });
});

describe('Writing mounting, programmatic open, generic release, and command catalog integration', () => {
  it('removes late mounts, replaces previous surface, opens for active/last-focused editor, and releases generic sites on close', async () => {
    unmountWritingAssistant();
    expect(isWritingAssistantMounted()).toBe(false);
    expect(isWritingAssistantActiveOnGenericPage()).toBe(false);

    let resolve!: (value: any) => void;
    const late = {remove: vi.fn()};
    m.shadow.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    const pending = mountWritingAssistant({} as any);
    unmountWritingAssistant();
    resolve(late);
    await pending;
    expect(late.remove).toHaveBeenCalledOnce();

    const current = {remove: vi.fn()};
    m.shadow.mockResolvedValue(current);
    await mountWritingAssistant({} as any);
    expect(isWritingAssistantMounted()).toBe(true);
    expect(isWritingAssistantActiveOnGenericPage()).toBe(true);

    // Panel controller controls generic active state (open OR background busy keeps host alive)
    let panelOpen = true;
    let panelBusy = false;
    registerWritingPanelController({isOpen: () => panelOpen, isBusy: () => panelBusy, close: () => { panelOpen = false; }});
    expect(isWritingAssistantActiveOnGenericPage()).toBe(true);
    panelOpen = false;
    panelBusy = true;
    expect(isWritingAssistantActiveOnGenericPage()).toBe(true);
    panelBusy = false;
    expect(isWritingAssistantActiveOnGenericPage()).toBe(false);
    // Optional isBusy absent defaults to false
    registerWritingPanelController({isOpen: () => false, close: () => {}});
    expect(isWritingAssistantActiveOnGenericPage()).toBe(false);

    // releaseGenericWritingAssistant keeps first-class pages mounted and unmounts generic pages
    releaseGenericWritingAssistant('https://mail.google.com/mail/u/0/#inbox');
    expect(isWritingAssistantMounted()).toBe(true);
    notifyGenericWritingClosed('https://example.com/article');
    expect(isWritingAssistantMounted()).toBe(false);
    // Safe no-op when unmounted / no releaser registered
    notifyGenericWritingClosed('https://example.com/article');

    // openWritingAssistantForActiveEditor
    const doc = parseHTML('<html><body><textarea id="ed">Hello</textarea><div id="plain">Plain</div></body></html>').document;
    const ed = doc.querySelector<HTMLElement>('#ed')!;
    Object.defineProperty(doc, 'activeElement', {configurable: true, value: ed});
    const openSpy = vi.fn();
    registerWritingOpenHandler(openSpy);

    m.config.on = false;
    expect(await openWritingAssistantForActiveEditor({} as any, doc, 'https://example.com/form')).toBe(false);
    m.config.on = true;
    m.config.writing.disabledDomains = ['example.com'];
    expect(await openWritingAssistantForActiveEditor({} as any, doc, 'https://example.com/form')).toBe(false);
    m.config.writing.disabledDomains = [];

    expect(await openWritingAssistantForActiveEditor({} as any, doc, 'https://example.com/form')).toBe(true);
    expect(openSpy).toHaveBeenCalledWith(ed);
    expect(isWritingAssistantMounted()).toBe(true);

    // Second call when already mounted reuses mount without re-calling createVueShadowUi
    const callsBefore = m.shadow.mock.calls.length;
    expect(await openWritingAssistantForActiveEditor({} as any, doc, 'https://example.com/form')).toBe(true);
    expect(m.shadow.mock.calls.length).toBe(callsBefore);

    // When focus moves away, falls back to lastFocusedEditor
    Object.defineProperty(doc, 'activeElement', {configurable: true, value: doc.querySelector('#plain')});
    expect(await openWritingAssistantForActiveEditor({} as any, doc, 'https://example.com/form')).toBe(true);

    // When no editor is focused or present on generic site, returns false
    recordFocusedWritingEditor(null);
    expect(await openWritingAssistantForActiveEditor({} as any, doc, 'https://example.com/form')).toBe(false);

    // On first-class site, falls back to first visible reply editor (skipping hidden ones) even when unfocused
    const ghDoc = parseHTML('<html><body><textarea id="hidden-ta" name="comment[body]"></textarea><textarea id="vis-ta" name="comment[body]"></textarea></body></html>').document;
    const hiddenTa = ghDoc.querySelector<HTMLElement>('#hidden-ta')!;
    const visTa = ghDoc.querySelector<HTMLElement>('#vis-ta')!;
    hiddenTa.getClientRects = () => [] as never;
    visTa.getClientRects = () => [{}] as never;
    Object.defineProperty(ghDoc, 'activeElement', {configurable: true, value: null});
    expect(await openWritingAssistantForActiveEditor({} as any, ghDoc, 'https://github.com/o/r/issues/1')).toBe(true);
    expect(openSpy).toHaveBeenLastCalledWith(visTa);

    // Mount failure during openWritingAssistantForActiveEditor clears pendingOpenTarget and returns false
    unmountWritingAssistant();
    registerWritingOpenHandler(null);
    m.shadow.mockRejectedValueOnce(new Error('shadow failed'));
    expect(await openWritingAssistantForActiveEditor({} as any, ghDoc, 'https://github.com/o/r/issues/1')).toBe(false);
    const lateSpy = vi.fn();
    registerWritingOpenHandler(lateSpy);
    expect(lateSpy).not.toHaveBeenCalled();

    // Public barrel re-exports mountWritingShortcut
    const pub = await import('@/src/features/writing-assistant/public');
    expect(typeof pub.mountWritingShortcut).toBe('function');

    // Ineligible URL returns false
    expect(await openWritingAssistantForActiveEditor({} as any, doc, 'chrome://settings')).toBe(false);
  });

  it('adds open-writing-assistant command with writingHotkey to command catalog when enabled', () => {
    const withOpen = buildDefaultCommandCatalog({
      translate: key => key,
      fullPageActive: false,
      displayMode: 1,
      floatingBallEnabled: true,
      smartHighlightEnabled: false,
      writingAssistantEnabled: true,
      canAreaTranslate: true,
      canOpenSidepanel: true,
      canOpenDocument: true,
      canSmartHighlight: true,
      canOpenWritingAssistant: true,
      shortcuts: {writingHotkey: 'Alt+Shift+W'},
    });
    const openCmd = withOpen.find(item => item.id === 'open-writing-assistant');
    expect(openCmd).toMatchObject({
      category: 'workspace',
      title: 'inputWriting.writing.commandOpen',
      description: 'inputWriting.writing.commandOpenDesc',
      shortcut: 'Alt+Shift+W',
      available: true,
    });

    const withoutOpen = buildDefaultCommandCatalog({
      translate: key => key,
      fullPageActive: false,
      displayMode: 1,
      floatingBallEnabled: true,
      smartHighlightEnabled: false,
      writingAssistantEnabled: false,
      canAreaTranslate: false,
      canOpenSidepanel: false,
      canOpenDocument: false,
      canSmartHighlight: false,
    });
    expect(withoutOpen.find(item => item.id === 'open-writing-assistant')).toBeUndefined();
  });

  it('wires open-writing-assistant and writingHotkey through commandPaletteFeature, runtime, and learningFeatures', async () => {
    const doc = parseHTML('<html><body><textarea id="ed">Draft</textarea></body></html>').document;
    const ed = doc.querySelector<HTMLElement>('#ed')!;
    Object.defineProperty(doc, 'activeElement', {configurable: true, value: ed});
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', {location: {href: 'https://example.com/article'}});
    try {
      const paletteRuntime = await import('@/src/features/command-palette/content/runtime');
      const {createCommandPaletteContentFeature} = await import('@/src/app/content/commandPaletteFeature');
      const {createLearningContentFeatures, openLazyWritingAssistantForActiveEditor} = await import('@/src/app/content/learningFeatures');
      await expect(openLazyWritingAssistantForActiveEditor({isInvalid: true} as any)).resolves.toBe(false);

      let capturedPayload: any = null;
      const fakePaletteUi = {
        shadowHost: {isConnected: true},
        remove: vi.fn(),
        mounted: {instance: {open: (payload: any) => { capturedPayload = payload; }, close: vi.fn(), isOpen: () => false}},
      };
      m.shadow.mockResolvedValue(fakePaletteUi);
      m.config.on = true;
      m.config.writing.enabled = true;
      m.config.writing.writingHotkey = '';

      const ctx = {isInvalid: false} as any;
      const capabilities = {browser: 'chrome', areaTranslation: false} as any;
      const feature = createCommandPaletteContentFeature(ctx, m.config, capabilities);
      feature.mount({ctx, signal: new AbortController().signal} as any);
      await paletteRuntime.openCommandPalette();
      const openCmd = capturedPayload.commands.find((c: any) => c.id === 'open-writing-assistant');
      expect(openCmd).toBeDefined();
      expect(openCmd.shortcut).toBeUndefined();

      // Execute open-writing-assistant through commandPaletteFeature -> content.openWritingAssistantForActiveEditor
      const openSpy = vi.fn();
      registerWritingOpenHandler(openSpy);
      await capturedPayload.onExecute('open-writing-assistant');
      expect(openSpy).toHaveBeenCalledWith(ed);
      feature.unmount!();

      // Also test command-palette runtime with openWritingAssistant port and omitted canOpenWritingAssistant
      const customOpen = vi.fn();
      paletteRuntime.mountCommandPalette(ctx, {
        isFullPageActive: () => false,
        toggleFullPage: vi.fn(),
        switchDisplayMode: vi.fn(),
        startSectionTranslation: vi.fn(),
        startAreaTranslation: vi.fn(),
        openSidepanel: vi.fn(),
        openDocumentTranslation: vi.fn(),
        openLearningCenter: vi.fn(),
        openSettings: vi.fn(),
        openWritingAssistant: customOpen,
        toggleFloatingBall: vi.fn(),
        toggleSmartHighlight: vi.fn(),
        isSmartHighlightActive: () => false,
        toggleWritingAssistant: vi.fn(),
        canAreaTranslate: () => false,
        canOpenSidepanel: () => false,
        canOpenDocument: () => false,
        canSmartHighlight: () => false,
      });
      await paletteRuntime.openCommandPalette();
      expect(capturedPayload.commands.find((c: any) => c.id === 'open-writing-assistant')?.available).toBe(true);
      await capturedPayload.onExecute('open-writing-assistant');
      expect(customOpen).toHaveBeenCalledOnce();
      paletteRuntime.unmountCommandPalette();

      // Verify learningFeatures writing-assistant lifecycle respects generic page active state
      const learning = createLearningContentFeatures(ctx, m.config, capabilities);
      const writingFeature = learning.find(item => item.id === 'writing-assistant')!;
      expect(writingFeature.isEnabled()).toBe(true);
      registerWritingPanelController({isOpen: () => false, close: vi.fn()});
      expect(writingFeature.isEnabled()).toBe(false);
      await writingFeature.mount({ctx, signal: new AbortController().signal} as any);
      expect(writingFeature.isMounted!()).toBe(true);
      writingFeature.unmount!();
      expect(writingFeature.isMounted!()).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('Writing background composition', () => {
  it('同步重入的配置更新保持最新快照，不让旧回调恢复旧取消基线', async () => {
    installWritingBackgroundRuntime();
    await Promise.resolve();
    const changed = m.subscribe.mock.calls[0][0];
    m.config.to = 'ja';
    m.handler.cancelAll.mockImplementationOnce(() => { m.config.to = 'en'; changed(m.config); });
    changed(m.config); expect(m.handler.cancelAll).toHaveBeenCalledTimes(2);
    changed(m.config); expect(m.handler.cancelAll).toHaveBeenCalledTimes(2);
  });

  it('冷启动 configReady 延迟水合期间不误取消首个等待请求，水合后真实配置变化正常取消', async () => {
    let resolveReady!: () => void;
    m.configReady = new Promise<void>(resolve => { resolveReady = resolve; });
    m.subscribe.mockImplementation(listener => {
      // 模拟真实 authority.ts：configReady 就绪后订阅会同步回放当前已水合配置。
      listener({...m.config});
      return m.unsubscribe;
    });
    const dispose = installWritingBackgroundRuntime();
    expect(m.subscribe).not.toHaveBeenCalled();

    // 模拟冷启动存储水合：在 configReady 完成前配置从默认值切换为用户真实配置。
    m.config.service = 'openai';
    m.config.token.openai = 'sk-hydrated';
    m.config.writing.tone = 'professional';
    resolveReady();
    await Promise.resolve();

    expect(m.subscribe).toHaveBeenCalledOnce();
    expect(m.handler.cancelAll).not.toHaveBeenCalled();

    // 水合后的真实配置变化仍正常触发取消。
    const changed = m.subscribe.mock.calls[0][0];
    m.config.writing.tone = 'friendly';
    changed(m.config);
    expect(m.handler.cancelAll).toHaveBeenCalledOnce();
    dispose();
    expect(m.unsubscribe).toHaveBeenCalledOnce();
  });

  it('configReady 完成前提前 dispose 不会泄漏配置订阅，拒绝的 configReady 不会触发未处理异常', async () => {
    let resolveReady!: () => void;
    m.configReady = new Promise<void>(resolve => { resolveReady = resolve; });
    const dispose = installWritingBackgroundRuntime();
    dispose();
    expect(m.unsubscribe).not.toHaveBeenCalled();
    expect(m.handler.cancelAll).toHaveBeenCalledOnce();

    resolveReady();
    await Promise.resolve();
    await Promise.resolve();
    expect(m.subscribe).not.toHaveBeenCalled();

    m.configReady = Promise.reject(new Error('storage unavailable'));
    installWritingBackgroundRuntime();
    await Promise.resolve();
    await Promise.resolve();
    expect(m.subscribe).not.toHaveBeenCalled();
  });

  it('recognizes first-class and generic HTTP/HTTPS top-level routes and falls back to sender.url when tab.url is undefined', () => {
    installWritingBackgroundRuntime();
    const {eligibility} = m.handlerFactory.mock.calls[0][0];
    for (const initialUrl of ['https://github.com/FluentRead/FluentRead', 'https://github.com/FluentRead/FluentRead/issues']) {
      for (const currentUrl of ['https://github.com/FluentRead/FluentRead/issues/1056', 'https://github.com/FluentRead/FluentRead/issues/new?template=bug.md', 'https://github.com/FluentRead/FluentRead/pull/1057/files']) {
        expect(eligibility({frameId: 0, url: initialUrl, tab: {url: currentUrl}})).toBeUndefined();
      }
    }
    // Fallback to sender.url when sender.tab?.url is undefined!
    expect(eligibility({frameId: 0, url: 'https://github.com/o/r/issues/1'})).toBeUndefined();
    expect(eligibility({frameId: 0, url: 'https://github.com/o/r/issues/1', tab: {}})).toBeUndefined();
    for (const url of ['https://outlook.cloud.microsoft/mail/', 'https://www.youtube.com/watch?v=1', 'https://linear.app/t/issue/1', 'https://gitlab.com/g/p/-/issues/1', 'https://example.com/blog', 'http://localhost:3000/editor']) {
      expect(eligibility({frameId: 0, url, tab: {url}}), url).toBeUndefined();
    }
  });

  it('rejects non-web, malformed or cross-origin current top-level routes', () => {
    installWritingBackgroundRuntime();
    const {eligibility} = m.handlerFactory.mock.calls[0][0];
    const url = 'https://github.com/FluentRead/FluentRead/issues/1056';
    for (const currentUrl of ['https://mail.google.com/mail/u/0/', 'https://github.com.evil.test/FluentRead/FluentRead/issues/1056', 'http://github.com/FluentRead/FluentRead/issues/1056', 'chrome://settings', 'file:///tmp/a.html', '!', '']) {
      expect(eligibility({frameId: 0, url, tab: {url: currentUrl}})).toContain('仅支持');
    }
    expect(eligibility({frameId: 0, tab: {url}})).toContain('仅支持');
    expect(eligibility({frameId: 0, url: '!', tab: {url}})).toContain('仅支持');
    expect(eligibility({frameId: 0})).toContain('仅支持');
  });

  it('keeps child frames and senders without frame identity bound to their own routes', () => {
    installWritingBackgroundRuntime();
    const {eligibility} = m.handlerFactory.mock.calls[0][0];
    const url = 'https://github.com/FluentRead/FluentRead/issues/1056';
    for (const frameId of [1, undefined]) {
      expect(eligibility({frameId, url: 'file:///tmp/frame.html', tab: {url}})).toContain('仅支持');
      expect(eligibility({frameId, url: 'chrome-extension://ext/frame.html', tab: {url}})).toContain('仅支持');
      expect(eligibility({frameId, url, tab: {url: 'file:///tmp/parent.html'}})).toContain('仅支持');
      expect(eligibility({frameId, url, tab: {url: 'chrome://settings'}})).toContain('仅支持');
      expect(eligibility({frameId, url: 'https://example.com/', tab: {url}})).toBeUndefined();
      expect(eligibility({frameId, url, tab: {url: 'https://example.com/'}})).toBeUndefined();
    }
  });

  it('ignores harmless query/hash SPA updates on tabs.onUpdated and unsubscribes all 4 listeners on dispose', async () => {
    const run = vi.fn(async () => ({success: true}));
    m.runtimeFactory.mockReturnValue(run);
    const dispose = installWritingBackgroundRuntime();
    await Promise.resolve();
    const deps = m.handlerFactory.mock.calls[0][0];
    const sender = {url: 'https://github.com/a/b/issues/1', tab: {url: 'https://github.com/a/b/issues/1'}};

    expect(deps.eligibility({})).toContain('仅支持');
    expect(deps.eligibility({url: 'chrome://settings'})).toContain('仅支持');
    expect(deps.eligibility({url: 'https://example.com'})).toBeUndefined();
    expect(deps.eligibility(sender)).toBeUndefined();
    m.config.on = false; expect(deps.eligibility(sender)).toContain('停用'); m.config.on = true;
    m.config.writing.enabled = false; expect(deps.eligibility(sender)).toContain('停用'); m.config.writing.enabled = true;
    m.config.disabledExtensionDomains = ['github.com']; expect(deps.eligibility(sender)).toContain('禁用');
    m.config.disabledExtensionDomains = ['example.com']; expect(deps.eligibility({...sender, tab: {url: 'https://example.com'}})).toContain('禁用');
    m.config.disabledExtensionDomains = [];
    m.config.writing.disabledDomains = ['github.com']; expect(deps.eligibility(sender)).toContain('禁用');
    m.config.writing.disabledDomains = [];

    // Config subscription: ignores unrelated changes, recovers on private credential change, cancels non-translate on tone change
    const changed = m.subscribe.mock.calls[0][0];
    changed(m.config);
    expect(m.handler.cancelAll).not.toHaveBeenCalled();
    m.config.writing.referenceLanguage = 'es'; changed(m.config);
    m.config.writing.writingHotkey = 'Ctrl+Shift+U'; changed(m.config);
    m.config.customOpenAIProviders = [{id: 'custom:test', name: 'Test', endpoint: 'https://example.test/v1', models: []}]; changed(m.config);
    expect(m.handler.cancelAll).not.toHaveBeenCalled();

    m.config.writing.tone = 'friendly'; changed(m.config);
    expect(m.handler.cancelAll).toHaveBeenCalledTimes(1);
    const predicate = m.handler.cancelAll.mock.calls[0][0];
    expect(predicate({intent: 'draft', language: 'en'})).toBe(true);
    expect(predicate({intent: 'translate', language: 'en'})).toBe(false);

    // Private token change triggers recovery callback; proxy set is included in publicInputs
    m.config.writing.service = 'openai'; m.config.writing.model = 'gpt-4o'; m.config.proxy.openai = 'https://proxy.example.test'; changed(m.config);
    m.config.token.openai = 'new-secret-key'; changed(m.config);
    const recoverCb = m.handler.cancelAll.mock.calls.at(-1)![1];
    expect(typeof recoverCb).toBe('function');
    expect(recoverCb()).toBe(true);

    // Changing global target language cancels translate requests targeting 'target'
    m.config.to = 'fr'; changed(m.config);
    const targetPred = m.handler.cancelAll.mock.calls.at(-1)![0];
    expect(targetPred({intent: 'translate', language: 'target'})).toBe(true);
    expect(targetPred({intent: 'translate', language: 'en'})).toBe(false);

    // Custom provider switch updates publicInputs (no recovery); DeepSeek thinking check also covered
    m.config.writing.service = 'deepseek'; m.config.writing.model = 'deepseek-reasoner'; changed(m.config);
    m.config.writing.service = 'custom:test'; m.config.writing.model = 'custom-model'; changed(m.config);
    expect(m.handler.cancelAll.mock.calls.at(-1)![1]).toBeUndefined();

    // Connect records tab route (also tolerates options page without tab.id or missing URL)
    const onConnect = m.onConnect.mock.calls[0][0];
    const onRemoved = m.removed.mock.calls[0][0];
    const onUpdated = m.updated.mock.calls[0][0];

    onConnect({sender: {url: 'chrome-extension://ext/options.html'}});
    onConnect({sender: {tab: {id: 12}}});
    onConnect({sender: {tab: {id: 10, url: 'https://mail.google.com/mail/u/0/#inbox/1'}}});
    expect(m.handler.connect).toHaveBeenCalledTimes(3);
    // Gmail ?compose=... or hash update -> same origin + pathname -> NOT cancelled!
    onUpdated(10, {url: 'https://mail.google.com/mail/u/0/#inbox/1?compose=abc'});
    onUpdated(10, {status: 'complete'});
    expect(m.handler.cancelTab).not.toHaveBeenCalled();
    // Real pathname change -> cancelled!
    onUpdated(10, {url: 'https://mail.google.com/mail/u/1/#inbox/2'});
    expect(m.handler.cancelTab).toHaveBeenCalledWith(10);
    // Subframe loading without URL change or same-route loading -> NOT cancelled!
    onUpdated(10, {status: 'loading'});
    onUpdated(10, {status: 'loading'}, {url: 'https://mail.google.com/mail/u/1/#inbox/3?compose=xyz'});
    onUpdated(10, {status: 'loading', url: 'https://mail.google.com/mail/u/1/#inbox/4?compose=def'});
    expect(m.handler.cancelTab).toHaveBeenCalledTimes(1);
    // Loading with changed route (via change.url or tab.url) -> cancelled!
    onUpdated(10, {status: 'loading', url: 'not-a-valid-url'});
    onUpdated(10, {status: 'loading'}, {url: 'https://mail.google.com/mail/u/2/#inbox/1'});
    expect(m.handler.cancelTab).toHaveBeenCalledTimes(3);
    // Loading on untracked tab with tab.url -> NOT cancelled (no prior route)!
    onUpdated(99, {status: 'loading'}, {url: 'https://example.com/fresh'});
    expect(m.handler.cancelTab).toHaveBeenCalledTimes(3);
    // Unknown tab url update -> cancelled!
    onUpdated(11, {url: 'https://github.com/o/r/issues/2'});
    expect(m.handler.cancelTab).toHaveBeenCalledWith(11);
    onRemoved(10);
    expect(m.handler.cancelTab).toHaveBeenCalledWith(10);

    // Run invokes runtimeFactory & records model usage
    await deps.run(request, new AbortController().signal, vi.fn(), sender);
    expect(m.runtimeFactory.mock.calls[0][0]()).toBe(m.config);
    m.record.mockRejectedValue(new Error('storage'));
    m.runtimeFactory.mock.calls[0][1]({purpose: 'writing'});
    await Promise.resolve();
    expect(m.record).toHaveBeenCalledWith([{purpose: 'writing'}], 3);

    // Non-destructive cancelAll cancels in-flight requests without tearing down any listener
    m.handler.cancelAll.mockClear();
    dispose.cancelAll();
    expect(m.handler.cancelAll).toHaveBeenCalledOnce();
    expect(m.offConnect).not.toHaveBeenCalled();
    expect(m.offRemoved).not.toHaveBeenCalled();
    expect(m.offUpdated).not.toHaveBeenCalled();
    expect(m.unsubscribe).not.toHaveBeenCalled();

    // Dispose unsubscribes all 4 listeners cleanly!
    dispose();
    expect(m.offConnect).toHaveBeenCalledWith(onConnect);
    expect(m.offRemoved).toHaveBeenCalledWith(onRemoved);
    expect(m.offUpdated).toHaveBeenCalledWith(onUpdated);
    expect(m.unsubscribe).toHaveBeenCalledOnce();
    expect(m.handler.cancelAll).toHaveBeenCalledTimes(2);
  });
});
