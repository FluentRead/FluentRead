import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';

const mocks = vi.hoisted(() => ({
  subscribeMangaTranslation: vi.fn(),
  showPageNotice: vi.fn(),
  dismissPageNotice: vi.fn(),
  openMangaEntry: vi.fn(),
  unsubscribeMangaTranslation: vi.fn(),
  subscribeMangaReading: vi.fn(),
  unsubscribeMangaReading: vi.fn(),
  openMangaReading: vi.fn(),
  config: {
    on: true,
    theme: 'auto',
    display: 1,
    uiLanguage: 'zh-CN',
    commandPaletteEnabled: true,
    commandPaletteHotkey: 'Alt+K',
    customCommandPaletteHotkey: '',
    translationOnlyDomains: [] as string[],
    disableFloatingBall: false,
    floatingBallPosition: '' as '' | 'left' | 'right',
    floatingBallVerticalPosition: null as number | null,
    floatingBallToolsDisplay: 'hover',
    floatingBallHoverDelay: 0,
    floatingBallClickAction: 'translate',
    floatingBallCompact: false,
    floatingBallSettingsEntryVisible: true,
    floatingBallCollapsedOpacity: 52,
    floatingBallDefaultMargin: 0,
    floatingBallPopoutMargin: 20,
    floatingBallDisabledDomains: [] as string[],
    translationProgressPanelEnabled: true,
  },
  isCommandPaletteMounted: vi.fn(),
  openCommandPalette: vi.fn(),
  createVueShadowUi: vi.fn(),
  createAnchoredPopup: vi.fn(),
  togglePopup: vi.fn(),
  closePopup: vi.fn(),
  requestConfigPatch: vi.fn(),
  getURL: vi.fn(),
  subscribeConfig: vi.fn(),
  unsubscribeConfig: vi.fn(),
  sendMessage: vi.fn(),
  autoTranslateEnglishPage: vi.fn(),
  isFullPageTranslationActive: vi.fn(),
  getTranslationToolbarStatus: vi.fn(),
  subscribeTranslationToolbarStatus: vi.fn(),
  unsubscribeTranslationToolbarStatus: vi.fn(),
  restoreOriginalContent: vi.fn(),
  subscribeFullPageTranslationProgress: vi.fn(),
  unsubscribeFullPageTranslationProgress: vi.fn(),
}));

vi.mock('@/src/services/config/store', () => ({
  config: mocks.config,
  requestConfigPatch: mocks.requestConfigPatch,
  subscribeConfig: mocks.subscribeConfig,
}));
vi.mock('@/src/features/floating-ball/content/anchoredPopup', () => ({createAnchoredPopup: mocks.createAnchoredPopup}));
vi.mock('@/src/platform/shadow-ui', () => ({createVueShadowUi: mocks.createVueShadowUi}));
vi.mock('webextension-polyfill', () => ({
  default: {
    runtime: {
      getURL: mocks.getURL,
      sendMessage: mocks.sendMessage,
    },
  },
}));
vi.mock('@/src/features/full-page-translation/public', () => ({
  autoTranslateEnglishPage: mocks.autoTranslateEnglishPage,
  isFullPageTranslationActive: mocks.isFullPageTranslationActive,
  getTranslationToolbarStatus: mocks.getTranslationToolbarStatus,
  subscribeTranslationToolbarStatus: mocks.subscribeTranslationToolbarStatus,
  restoreOriginalContent: mocks.restoreOriginalContent,
  subscribeFullPageTranslationProgress: mocks.subscribeFullPageTranslationProgress,
}));
vi.mock('@/src/features/image-translation/bridge/public', () => ({subscribeMangaTranslation: mocks.subscribeMangaTranslation, openMangaEntry: mocks.openMangaEntry,subscribeMangaReading:mocks.subscribeMangaReading,openMangaReading:mocks.openMangaReading}));
vi.mock('@/src/features/command-palette/public', () => ({isCommandPaletteMounted: mocks.isCommandPaletteMounted, openCommandPalette: mocks.openCommandPalette}));
vi.mock('@/src/features/page-notice/public', () => ({showPageNotice:mocks.showPageNotice,dismissPageNotice:mocks.dismissPageNotice}));
vi.mock('@/src/features/floating-ball/ui/FloatingBall.vue', () => ({default: {name: 'FloatingBall'}}));
vi.mock('@/src/features/full-page-translation/ui/TranslationProgressPanel.vue', () => ({
  default: {name: 'TranslationProgressPanel'},
}));

interface MockUi {
  mounted?: {instance?: unknown};
  remove: ReturnType<typeof vi.fn>;
  shadowHost: HTMLElement;
  uiContainer: HTMLElement;
}

function ui(instance: unknown = {mounted: true}): MockUi {
  const shadowHost = document.createElement('div');
  document.documentElement.append(shadowHost);
  return {
    mounted: {instance},
    remove: vi.fn(() => shadowHost.remove()),
    shadowHost,
    uiContainer: document.createElement('body'),
  };
}

function pendingUi(): {promise: Promise<MockUi>; resolve: (value: MockUi) => void; reject: (error: unknown) => void} {
  let resolve!: (value: MockUi) => void;
  let reject!: (error: unknown) => void;
  return {
    promise: new Promise<MockUi>((done, fail) => {
      resolve = done;
      reject = fail;
    }),
    resolve,
    reject,
  };
}

beforeEach(() => {
  vi.stubEnv('BROWSER', 'chrome');
  const parsed = parseHTML('<!doctype html><html><body></body></html>');
  vi.stubGlobal('window', parsed.window);
  vi.stubGlobal('document', parsed.document);
  vi.stubGlobal('Event', parsed.window.Event);
  vi.stubGlobal('HTMLElement', parsed.window.HTMLElement);
  vi.resetModules();
  Object.assign(mocks.config, {
    on: true,
    display: 1,
    uiLanguage: 'zh-CN',
    commandPaletteEnabled: true,
    commandPaletteHotkey: 'Alt+K',
    customCommandPaletteHotkey: '',
    translationOnlyDomains: [],
    disableFloatingBall: false,
    floatingBallPosition: '',
    floatingBallVerticalPosition: null,
    floatingBallToolsDisplay: 'hover',
    floatingBallHoverDelay: 0,
    floatingBallClickAction: 'translate',
    floatingBallCompact: false,
    floatingBallSettingsEntryVisible: true,
    floatingBallCollapsedOpacity: 52,
    floatingBallDefaultMargin: 0,
    floatingBallPopoutMargin: 20,
    floatingBallDisabledDomains: [],
    translationProgressPanelEnabled: true,
  });
  for (const mock of [
    mocks.isCommandPaletteMounted,
    mocks.openCommandPalette,
    mocks.subscribeMangaTranslation,
    mocks.showPageNotice,
    mocks.dismissPageNotice,
    mocks.openMangaEntry,
    mocks.unsubscribeMangaTranslation,
    mocks.subscribeMangaReading,
    mocks.unsubscribeMangaReading,
    mocks.openMangaReading,
    mocks.createVueShadowUi,
    mocks.createAnchoredPopup,
    mocks.togglePopup,
    mocks.closePopup,
    mocks.requestConfigPatch,
    mocks.getURL,
    mocks.sendMessage,
    mocks.autoTranslateEnglishPage,
    mocks.isFullPageTranslationActive,
    mocks.getTranslationToolbarStatus,
    mocks.subscribeTranslationToolbarStatus,
    mocks.unsubscribeTranslationToolbarStatus,
    mocks.restoreOriginalContent,
    mocks.subscribeFullPageTranslationProgress,
    mocks.unsubscribeFullPageTranslationProgress,
    mocks.subscribeConfig,
    mocks.unsubscribeConfig,
  ]) mock.mockReset();
  mocks.requestConfigPatch.mockImplementation(async (patch: Record<string, unknown>) => {
    Object.assign(mocks.config, patch);
  });
  mocks.isCommandPaletteMounted.mockReturnValue(true);
  mocks.openCommandPalette.mockResolvedValue(undefined);
  mocks.subscribeMangaTranslation.mockImplementation(listener => {listener({available: false, active: false, pending: false, errors: 0}); return mocks.unsubscribeMangaTranslation;});
  mocks.subscribeMangaReading.mockImplementation(listener => {listener(false);return mocks.unsubscribeMangaReading;});
  mocks.sendMessage.mockResolvedValue({success: true});
  mocks.getURL.mockImplementation((path:string)=>`chrome-extension://fixture${path}`);
  mocks.autoTranslateEnglishPage.mockResolvedValue(undefined);
  mocks.isFullPageTranslationActive.mockReturnValue(false);
  mocks.getTranslationToolbarStatus.mockReturnValue('idle');
  mocks.subscribeTranslationToolbarStatus.mockReturnValue(mocks.unsubscribeTranslationToolbarStatus);
  mocks.subscribeFullPageTranslationProgress.mockReturnValue(mocks.unsubscribeFullPageTranslationProgress);
  mocks.subscribeConfig.mockReturnValue(mocks.unsubscribeConfig);
  mocks.createAnchoredPopup.mockReturnValue({toggle: mocks.togglePopup.mockResolvedValue(undefined), close: mocks.closePopup});
});

afterEach(() => {vi.unstubAllGlobals(); vi.unstubAllEnvs();});

describe('悬浮球 content runtime', () => {
  it('在没有上下文或功能被禁用时不创建 UI', async () => {
    const runtime = await import('@/src/features/floating-ball/content/runtime');
    expect(runtime.mountFloatingBall()).toBeUndefined();
    mocks.config.disableFloatingBall = true;
    expect(runtime.mountFloatingBall({} as never)).toBeNull();
    expect(mocks.createVueShadowUi).not.toHaveBeenCalled();
    expect(runtime.getFloatingBallAnchorElement()).toBeNull();
  });

  it('本次隐藏要求可信点击，卸载入口后同一文档无法重新挂载', async () => {
    const mounted = ui();
    mocks.createVueShadowUi.mockResolvedValue(mounted);
    const runtime = await import('@/src/features/floating-ball/content/runtime');
    await runtime.mountFloatingBall({} as never);
    const {onHide} = mocks.createVueShadowUi.mock.calls[0][1].props;
    await onHide('page', {isTrusted: false});
    expect(mounted.remove).not.toHaveBeenCalled();
    await onHide('page', {isTrusted: true});
    expect(mounted.remove).toHaveBeenCalledOnce();
    expect(runtime.isFloatingBallAllowedOnPage()).toBe(false);
    expect(runtime.isFloatingBallHiddenForPage()).toBe(true);
    expect(runtime.mountFloatingBall()).toBeNull();
    expect(mocks.createVueShadowUi).toHaveBeenCalledOnce();
    expect(mocks.requestConfigPatch).not.toHaveBeenCalled();
    expect(mocks.restoreOriginalContent).not.toHaveBeenCalled();
    // 可主动取消当前文档临时隐藏并恢复挂载；未隐藏或禁用时不重复挂载。
    mocks.config.disableFloatingBall = true;
    runtime.restoreFloatingBallForPage();
    expect(runtime.isFloatingBallHiddenForPage()).toBe(false);
    expect(mocks.createVueShadowUi).toHaveBeenCalledOnce();
    runtime.restoreFloatingBallForPage();
    mocks.config.disableFloatingBall = false;
    await onHide('page', {isTrusted: true});
    expect(runtime.isFloatingBallHiddenForPage()).toBe(true);
    runtime.restoreFloatingBallForPage();
    await vi.waitFor(() => expect(mocks.createVueShadowUi).toHaveBeenCalledTimes(2));
    runtime.unmountFloatingBall();
  });

  it('userscript 临时隐藏悬浮球后给出可恢复提示，并隔离通知异常与失效上下文', async () => {
    vi.stubEnv('BROWSER', 'userscript');
    const context = {isInvalid: false};
    mocks.createVueShadowUi.mockResolvedValue(ui());
    const runtime = await import('@/src/features/floating-ball/content/runtime');
    try {
      await runtime.mountFloatingBall(context as never);
      const {onHide} = mocks.createVueShadowUi.mock.calls[0][1].props;
      const observedHidden: boolean[] = [];
      const unsubscribeHidden = runtime.subscribeFloatingBallHiddenForPage((hidden) => {
        observedHidden.push(hidden);
      });
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const unsubscribeThrowing = runtime.subscribeFloatingBallHiddenForPage(() => {
        throw new Error('listener boom');
      });
      await onHide('page', {isTrusted: true});
      expect(observedHidden).toEqual([true]);
      expect(consoleError).toHaveBeenCalledWith('[FluentRead] 悬浮球隐藏状态通知失败', expect.any(Error));
      unsubscribeThrowing();
      consoleError.mockRestore();
      expect(mocks.showPageNotice).toHaveBeenCalledWith(
        '悬浮球已临时隐藏，刷新页面或从脚本菜单可恢复。',
        'success',
        {key: 'userscript-floating-ball-hidden'},
      );
      runtime.restoreFloatingBallForPage();
      expect(observedHidden).toEqual([true, false]);
      unsubscribeHidden();
      await vi.waitFor(() => expect(mocks.createVueShadowUi).toHaveBeenCalledTimes(2));
      mocks.showPageNotice.mockImplementationOnce(() => {throw new Error('notice unavailable');});
      await onHide('page', {isTrusted: true});
      expect(observedHidden).toEqual([true, false]);
      expect(runtime.isFloatingBallHiddenForPage()).toBe(true);
      runtime.restoreFloatingBallForPage();
      await vi.waitFor(() => expect(mocks.createVueShadowUi).toHaveBeenCalledTimes(3));
      mocks.showPageNotice.mockClear();
      context.isInvalid = true;
      await onHide('page', {isTrusted: true});
      expect(mocks.showPageNotice).not.toHaveBeenCalled();
    } finally {
      runtime.restoreFloatingBallForPage();
      runtime.unmountFloatingBall();
      vi.unstubAllEnvs();
    }
  });

  it('网站和全局隐藏通过各自的配置字段保存，并保留已有网站', async () => {
    vi.stubGlobal('location', {href: 'https://docs.example.com/article'});
    mocks.config.floatingBallDisabledDomains = ['other.net'];
    mocks.createVueShadowUi.mockResolvedValue(ui());
    const runtime = await import('@/src/features/floating-ball/content/runtime');
    await runtime.mountFloatingBall({} as never);
    const {onHide, canHideOnSite} = mocks.createVueShadowUi.mock.calls[0][1].props;
    expect(canHideOnSite).toBe(true);
    await onHide('site', {isTrusted: true});
    expect(mocks.requestConfigPatch).toHaveBeenLastCalledWith(
      {floatingBallDisabledDomains: ['other.net', 'example.com']}, expect.any(Function),
    );
    expect(runtime.isFloatingBallAllowedOnPage()).toBe(false);
    await onHide('global', {isTrusted: true});
    expect(mocks.requestConfigPatch).toHaveBeenLastCalledWith({disableFloatingBall: true}, expect.any(Function));
    expect(mocks.config.on).toBe(true);
    runtime.unmountFloatingBall();
  });

  it('没有可保存的站点时不提供网站隐藏，也不写入规则', async () => {
    vi.stubGlobal('location', {href: 'file:///reading.html'});
    mocks.createVueShadowUi.mockResolvedValue(ui());
    const runtime = await import('@/src/features/floating-ball/content/runtime');
    await runtime.mountFloatingBall({} as never);
    const {onHide, canHideOnSite} = mocks.createVueShadowUi.mock.calls[0][1].props;
    expect(canHideOnSite).toBe(false);
    await onHide('site', {isTrusted: true});
    expect(mocks.requestConfigPatch).not.toHaveBeenCalled();
    runtime.unmountFloatingBall();
  });

  it.each([false, true])('隐藏设置保存失败后保留入口并仅在有效页面提示，失效=%s', async invalid => {
    const mounted = ui();
    const context = {isInvalid: false};
    const error = new Error('save unavailable');
    mocks.createVueShadowUi.mockResolvedValue(mounted);
    mocks.requestConfigPatch.mockRejectedValueOnce(error);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const runtime = await import('@/src/features/floating-ball/content/runtime');
    try {
      await runtime.mountFloatingBall(context as never);
      context.isInvalid = invalid;
      const {onHide} = mocks.createVueShadowUi.mock.calls[0][1].props;
      await onHide('global', {isTrusted: true});
      expect(consoleError).toHaveBeenCalledExactlyOnceWith('[FluentRead] 保存悬浮球隐藏设置失败', error);
      expect(mounted.remove).not.toHaveBeenCalled();
      if (invalid) expect(mocks.showPageNotice).not.toHaveBeenCalled();
      else expect(mocks.showPageNotice).toHaveBeenCalledExactlyOnceWith('无法保存悬浮球隐藏设置，请重试。', 'error');
    } finally {
      runtime.unmountFloatingBall();
      consoleError.mockRestore();
    }
  });

  it('通过关闭 Shadow DOM 组装交互，卸载只清理入口并保留全文会话', async () => {
    const toggleTranslation = vi.fn();
    const setTranslationState = vi.fn();
    const setTranslationStatus = vi.fn();
    const setPosition = vi.fn();
    const mountedUi = ui({toggleTranslation, setTranslationState, setTranslationStatus, setPosition});
    mocks.createVueShadowUi.mockResolvedValue(mountedUi);
    const runtime = await import('@/src/features/floating-ball/content/runtime');
    const context = {name: 'content'} as never;

    await expect(runtime.mountFloatingBall(context)).resolves.toEqual({toggleTranslation, setTranslationState, setTranslationStatus, setPosition});
    const [, options] = mocks.createVueShadowUi.mock.calls[0];
    expect(options).toEqual(expect.objectContaining({
      name: 'fluent-read-floating-ball-ui',
      hostId: 'fluent-read-floating-ball-container',
      mode: 'closed',
    }));
    expect(options.props).toEqual(expect.objectContaining({
      position: 'right',
      verticalPosition: null,
      logoUrl: 'chrome-extension://fixture/icon/128.png',
      initialTranslating: false,
      initialTranslationStatus: 'idle',
    }));
    expect(options.props.presentation).toEqual({
      theme: 'auto',
      toolsDisplay: 'hover',
      hoverDelay: 0,
      clickAction: 'translate',
      compact: false,
      settingsEntryVisible: true,
      collapsedOpacity: 52,
      defaultMargin: 0,
      popoutMargin: 20,
    });
    expect(runtime.mountFloatingBall()).toBeNull();
    expect(mocks.subscribeFullPageTranslationProgress).toHaveBeenCalledOnce();
    const progressListener = mocks.subscribeFullPageTranslationProgress.mock.calls[0][0];
    progressListener({active: true});
    progressListener({active: false});
    expect(setTranslationState).toHaveBeenNthCalledWith(1, true);
    expect(setTranslationState).toHaveBeenNthCalledWith(2, false);
    const statusListener = mocks.subscribeTranslationToolbarStatus.mock.calls[0][0];
    statusListener('translating');
    statusListener('error');
    statusListener('translated');
    expect(setTranslationStatus.mock.calls).toEqual([['translating'], ['error'], ['translated']]);

    options.props.onSettingsClick({isTrusted: true, currentTarget: document.createElement('button')});
    options.props.onPositionChanged('left', 0.25);
    await Promise.resolve();
    expect(mocks.togglePopup).toHaveBeenCalledWith(expect.any(HTMLElement));
    expect(mocks.config.floatingBallPosition).toBe('left');
    expect(mocks.config.floatingBallVerticalPosition).toBe(0.25);
    expect(mocks.requestConfigPatch).toHaveBeenCalledWith({
      floatingBallPosition: 'left', floatingBallVerticalPosition: 0.25,
    }, expect.any(Function));
    const configListener = mocks.subscribeConfig.mock.calls[0][0];
    configListener({...mocks.config, floatingBallPosition: 'right', floatingBallVerticalPosition: 0.75});
    expect(setPosition).toHaveBeenCalledWith('right', 0.75);

    mocks.isFullPageTranslationActive.mockReturnValueOnce(true);
    options.props.onTranslationToggle(true);
    expect(mocks.autoTranslateEnglishPage).not.toHaveBeenCalled();
    mocks.isFullPageTranslationActive.mockReturnValueOnce(false);
    options.props.onTranslationToggle(true);
    expect(mocks.autoTranslateEnglishPage).toHaveBeenCalledOnce();
    mocks.isFullPageTranslationActive.mockReturnValueOnce(true);
    options.props.onTranslationToggle(false);
    expect(mocks.restoreOriginalContent).toHaveBeenCalledOnce();

    mocks.isFullPageTranslationActive.mockReturnValueOnce(true);
    runtime.unmountFloatingBall();
    runtime.unmountFloatingBall();
    expect(mountedUi.remove).toHaveBeenCalledOnce();
    expect(mocks.unsubscribeFullPageTranslationProgress).toHaveBeenCalledOnce();
    expect(mocks.unsubscribeTranslationToolbarStatus).toHaveBeenCalledOnce();
    expect(mocks.unsubscribeConfig).toHaveBeenCalledOnce();
    expect(mocks.restoreOriginalContent).toHaveBeenCalledOnce();
  });

  it.each(['setting', 'site-rule'] as const)('隐藏浮球保留译文会话，重新挂载使用当前结果状态 (%s)', async (reason) => {
    vi.stubGlobal('location', {href: 'https://news.example.com/article'});
    mocks.isFullPageTranslationActive.mockReturnValue(true);
    mocks.getTranslationToolbarStatus.mockReturnValue('error');
    const first = ui({setTranslationState: vi.fn(), setTranslationStatus: vi.fn()});
    const second = ui({setTranslationState: vi.fn(), setTranslationStatus: vi.fn()});
    mocks.createVueShadowUi.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const runtime = await import('@/src/features/floating-ball/content/runtime');
    await runtime.mountFloatingBall({} as never);
    const staleProgress = mocks.subscribeFullPageTranslationProgress.mock.calls[0][0];
    const staleStatus = mocks.subscribeTranslationToolbarStatus.mock.calls[0][0];
    if (reason === 'setting') mocks.config.disableFloatingBall = true;
    else mocks.config.floatingBallDisabledDomains = ['example.com'];
    runtime.unmountFloatingBall();
    await runtime.mountFloatingBall();
    expect(mocks.createVueShadowUi).toHaveBeenCalledOnce();
    expect(mocks.restoreOriginalContent).not.toHaveBeenCalled();
    expect(mocks.isFullPageTranslationActive()).toBe(true);
    mocks.config.disableFloatingBall = false;
    mocks.config.floatingBallDisabledDomains = [];
    mocks.getTranslationToolbarStatus.mockReturnValue('translated');
    await runtime.mountFloatingBall();
    expect(mocks.createVueShadowUi.mock.calls[1][1].props).toMatchObject({
      initialTranslating: true, initialTranslationStatus: 'translated',
    });
    staleProgress({active: false}); staleStatus('idle');
    expect((second.mounted!.instance as any).setTranslationState).not.toHaveBeenCalled();
    expect((second.mounted!.instance as any).setTranslationStatus).not.toHaveBeenCalled();
    runtime.unmountFloatingBall();
    expect(first.remove).toHaveBeenCalledOnce();
    expect(second.remove).toHaveBeenCalledOnce();
    expect(mocks.restoreOriginalContent).not.toHaveBeenCalled();
  });

  it('异步挂载中新增的浮球站点禁用规则拦住迟到入口', async () => {
    vi.stubGlobal('location', {href: 'https://news.example.com/article'});
    const deferred = pendingUi();
    mocks.createVueShadowUi.mockReturnValue(deferred.promise);
    const runtime = await import('@/src/features/floating-ball/content/runtime');
    const request = runtime.mountFloatingBall({} as never);
    mocks.config.floatingBallDisabledDomains = ['example.com'];
    const stale = ui(); deferred.resolve(stale);
    await expect(request).resolves.toBeNull();
    expect(stale.remove).toHaveBeenCalledOnce();
    expect(mocks.subscribeTranslationToolbarStatus).not.toHaveBeenCalled();
    expect(mocks.restoreOriginalContent).not.toHaveBeenCalled();
  });

  it('设置页改动高级外观后不重新挂载即同步展示契约', async () => {
    const mountedUi = ui({toggleTranslation: vi.fn(), setTranslationState: vi.fn()});
    mocks.createVueShadowUi.mockResolvedValue(mountedUi);
    const runtime = await import('@/src/features/floating-ball/content/runtime');

    await runtime.mountFloatingBall({} as never);
    const [, options] = mocks.createVueShadowUi.mock.calls[0];
    const presentation = options.props.presentation;
    const listener = mocks.subscribeConfig.mock.calls[0][0];

    listener({
      theme: 'dark',
      floatingBallToolsDisplay: 'always',
      floatingBallHoverDelay: 500,
      floatingBallClickAction: 'none',
      floatingBallCompact: true,
      floatingBallSettingsEntryVisible: false,
      floatingBallCollapsedOpacity: 20,
      floatingBallDefaultMargin: -18,
      floatingBallPopoutMargin: 30,
    });

    expect(presentation).toEqual({
      theme: 'dark',
      toolsDisplay: 'always',
      hoverDelay: 500,
      clickAction: 'none',
      compact: true,
      settingsEntryVisible: false,
      collapsedOpacity: 20,
      defaultMargin: -18,
      popoutMargin: 30,
    });
    expect(mocks.createVueShadowUi).toHaveBeenCalledOnce();

    // 卸载后到达的配置广播不得继续写回已经释放的展示契约。
    runtime.unmountFloatingBall();
    listener({...mocks.config, floatingBallCompact: false, floatingBallToolsDisplay: 'hidden'});
    expect(presentation.toolsDisplay).toBe('always');
  });

  it('仅视频全屏时隐藏悬浮球，普通元素全屏不隐藏，退出后恢复并在卸载时清理监听', async () => {
    const mountedUi = ui({toggleTranslation: vi.fn(), setTranslationState: vi.fn()});
    mocks.createVueShadowUi.mockResolvedValue(mountedUi);
    const runtime = await import('@/src/features/floating-ball/content/runtime');
    const fullscreenElement = document.createElement('video');

    Object.defineProperty(document, 'fullscreenElement', {configurable: true, value: fullscreenElement});
    await runtime.mountFloatingBall({} as never);
    // Shadow 内的 :host display:block!important 会覆盖宿主行内样式，必须隐藏内部挂载容器。
    expect(mountedUi.uiContainer.style.getPropertyValue('display')).toBe('none');
    expect(mountedUi.shadowHost.style.getPropertyValue('display')).toBeFalsy();

    Object.defineProperty(document, 'fullscreenElement', {configurable: true, value: null});
    document.dispatchEvent(new Event('fullscreenchange'));
    expect(mountedUi.uiContainer.style.getPropertyValue('display')).toBeFalsy();

    // 图片/文档等普通内容全屏时，即使页面其他位置存在视频，也不能误判为视频全屏。
    const nonVideoFullscreenElement = document.createElement('div');
    nonVideoFullscreenElement.append(document.createElement('img'));
    document.body.append(document.createElement('video'));
    Object.defineProperty(document, 'fullscreenElement', {configurable: true, value: nonVideoFullscreenElement});
    document.dispatchEvent(new Event('fullscreenchange'));
    expect(mountedUi.uiContainer.style.getPropertyValue('display')).toBeFalsy();

    // YouTube 等站点通常让播放器容器进入全屏，而不是让 video 元素本身进入全屏。
    const videoPlayer = document.createElement('div');
    const nestedPlayer = document.createElement('div');
    nestedPlayer.append(document.createElement('video'));
    videoPlayer.append(nestedPlayer);
    Object.defineProperty(document, 'fullscreenElement', {configurable: true, value: videoPlayer});
    document.dispatchEvent(new Event('fullscreenchange'));
    expect(mountedUi.uiContainer.style.getPropertyValue('display')).toBe('none');

    Object.defineProperty(document, 'fullscreenElement', {configurable: true, value: fullscreenElement});
    runtime.unmountFloatingBall();
    document.dispatchEvent(new Event('fullscreenchange'));
    expect(mountedUi.uiContainer.style.getPropertyValue('display')).toBeFalsy();
    Object.defineProperty(document, 'fullscreenElement', {configurable: true, value: null});
  });

  it('站点在悬浮球禁用名单中时不挂载，移出名单后恢复', async () => {
    const originalLocation = Reflect.get(globalThis, 'location');
    Reflect.set(globalThis, 'location', {href: 'https://mail.example.com/inbox'});
    mocks.config.floatingBallDisabledDomains = ['example.com'];
    const mountedUi = ui({toggleTranslation: vi.fn()});
    mocks.createVueShadowUi.mockResolvedValue(mountedUi);
    const runtime = await import('@/src/features/floating-ball/content/runtime');

    expect(runtime.isFloatingBallAllowedOnPage()).toBe(false);
    expect(runtime.mountFloatingBall({} as never)).toBeNull();
    expect(mocks.createVueShadowUi).not.toHaveBeenCalled();

    mocks.config.floatingBallDisabledDomains = [];
    expect(runtime.isFloatingBallAllowedOnPage('https://mail.example.com/inbox')).toBe(true);
    await expect(runtime.mountFloatingBall({} as never)).resolves.toEqual(expect.objectContaining({
      toggleTranslation: expect.any(Function),
    }));
    runtime.unmountFloatingBall();
    if (originalLocation === undefined) Reflect.deleteProperty(globalThis, 'location');
    else Reflect.set(globalThis, 'location', originalLocation);
  });

  it('userscript 悬浮球打开快捷面板、支持三档隐藏与锚点/弹窗状态同步', async () => {
    vi.stubEnv('BROWSER', 'userscript');
    vi.stubGlobal('location', {href: 'https://docs.example.com/article'});
    Object.defineProperty(document, 'fullscreenElement', {configurable: true, value: document.createElement('video')});
    const setPopupOpen = vi.fn();
    const mounted = ui({toggleTranslation: vi.fn(), setPopupOpen});
    const mainButton = document.createElement('button');
    mainButton.className = 'floating-ball-main';
    mounted.uiContainer.append(mainButton);
    mocks.createVueShadowUi.mockResolvedValueOnce(mounted);
    const runtime = await import('@/src/features/floating-ball/content/runtime');
    await runtime.mountFloatingBall({} as never);
    const {onSettingsClick, onHide, onHideMenuOpen, onPositionChanged, presentation, canHideOnSite} = mocks.createVueShadowUi.mock.calls[0][1].props;
    expect(canHideOnSite).toBe(true);
    expect(runtime.getFloatingBallAnchorElement()).toBe(mainButton);

    const anchorButton = document.createElement('button');
    document.body.append(anchorButton);
    onSettingsClick({isTrusted: true, currentTarget: anchorButton});
    await Promise.resolve();
    expect(mocks.sendMessage).toHaveBeenCalledWith({type: 'userscriptOpenQuickPanel'});
    expect(runtime.getFloatingBallAnchorElement()).toBe(anchorButton);

    runtime.setFloatingBallPopupOpen(true);
    expect(setPopupOpen).toHaveBeenCalledWith(true);
    onHideMenuOpen();
    expect(mocks.sendMessage).toHaveBeenCalledWith({type: 'userscriptCloseQuickPanel'});
    expect(setPopupOpen).toHaveBeenLastCalledWith(false);

    // 3-scope hide works in userscript (site & global persist via requestConfigPatch)
    await onHide('site', {isTrusted: true});
    expect(mocks.requestConfigPatch).toHaveBeenCalledWith(
      {floatingBallDisabledDomains: ['example.com']}, expect.any(Function),
    );
    await onHide('global', {isTrusted: true});
    expect(mocks.requestConfigPatch).toHaveBeenCalledWith(
      {disableFloatingBall: true}, expect.any(Function),
    );

    runtime.setFloatingBallPopupOpen(true);
    mocks.sendMessage.mockRejectedValueOnce(new Error('close failed'));
    onPositionChanged('left', 0.4);
    await Promise.resolve();
    expect(mocks.sendMessage).toHaveBeenCalledWith({type: 'userscriptCloseQuickPanel'});
    expect(mocks.requestConfigPatch).toHaveBeenCalledWith(
      {floatingBallPosition: 'left', floatingBallVerticalPosition: 0.4}, expect.any(Function),
    );
    mocks.subscribeConfig.mock.calls[0][0]({...mocks.config, floatingBallCompact: true});
    expect(presentation.compact).toBe(true);
    expect(mocks.createAnchoredPopup).not.toHaveBeenCalled();

    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.sendMessage.mockRejectedValueOnce(new Error('quick panel unavailable'));
    onSettingsClick({isTrusted: true, currentTarget: anchorButton});
    await Promise.resolve();
    expect(consoleError).toHaveBeenCalledWith('[FluentRead] 打开快捷面板失败', expect.any(Error));
    consoleError.mockRestore();

    // Unmounting floating ball (e.g. pause / site disable from Quick Panel) must NOT close Quick Panel
    runtime.setFloatingBallPopupOpen(true);
    mocks.sendMessage.mockClear();
    runtime.unmountFloatingBall();
    await Promise.resolve();
    expect(mocks.sendMessage).not.toHaveBeenCalledWith({type: 'userscriptCloseQuickPanel'});
    expect(runtime.getFloatingBallAnchorElement()).toBeNull();
    Object.defineProperty(document, 'fullscreenElement', {configurable: true, value: null});
  });

  it('uses the main control as a popup anchor when the event port has no current target and handles hidden tools', async () => {
    const runtime = await import('@/src/features/floating-ball/content/runtime'), mounted = ui();
    mocks.createVueShadowUi.mockResolvedValue(mounted); await runtime.mountFloatingBall({} as never);
    const click = mocks.createVueShadowUi.mock.calls[0][1].props.onSettingsClick;
    click(undefined); click({isTrusted: true, currentTarget: null}); expect(mocks.togglePopup).not.toHaveBeenCalled();
    const main = document.createElement('div'); main.className = 'floating-ball-main'; mounted.uiContainer.append(main);
    click({isTrusted: true, currentTarget: null}); expect(mocks.togglePopup).toHaveBeenCalledWith(main);
    Object.defineProperty(document, 'fullscreenElement', {configurable: true, value: document.createElement('video')}); document.dispatchEvent(new Event('fullscreenchange'));
    expect(mocks.closePopup).toHaveBeenCalledOnce(); expect(mounted.uiContainer.style.getPropertyValue('display')).toBe('none');
    Object.defineProperty(document, 'fullscreenElement', {configurable: true, value: null}); document.dispatchEvent(new Event('fullscreenchange'));
    expect(mounted.uiContainer.style.getPropertyValue('display')).toBeFalsy();
    mocks.subscribeConfig.mock.calls[0][0]({...mocks.config, floatingBallToolsDisplay: 'hidden'}); expect(mocks.closePopup).toHaveBeenCalled();
    runtime.unmountFloatingBall(); click({isTrusted: true, currentTarget: main}); expect(mocks.togglePopup).toHaveBeenCalledOnce();
  });

  it('仅可信设置事件打开页内面板，失败后可重试并在卸载时清理', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const setPopupOpen = vi.fn();
    mocks.createVueShadowUi.mockResolvedValueOnce(ui({toggleTranslation: vi.fn(), setPopupOpen}));
    const runtime = await import('@/src/features/floating-ball/content/runtime');
    await runtime.mountFloatingBall({} as never);
    const {onSettingsClick: click, onHideMenuOpen} = mocks.createVueShadowUi.mock.calls[0][1].props;
    onHideMenuOpen();
    expect(mocks.closePopup).not.toHaveBeenCalled();
    const button = document.createElement('button');
    click({isTrusted: false, currentTarget: button});
    expect(mocks.createAnchoredPopup).not.toHaveBeenCalled();
    mocks.togglePopup.mockRejectedValueOnce(new Error('popup denied'));
    click({isTrusted: true, currentTarget: button});
    await Promise.resolve();
    expect(consoleError).toHaveBeenCalledWith('[FluentRead] 打开扩展快捷面板失败', expect.any(Error));
    click({isTrusted: true, currentTarget: button});
    await Promise.resolve();
    expect(mocks.createAnchoredPopup).toHaveBeenCalledOnce();
    const ports = mocks.createAnchoredPopup.mock.calls[0][2];
    expect(ports.getUrl()).toBe('chrome-extension://fixture/popup.html');
    await ports.request();
    expect(mocks.sendMessage).toHaveBeenLastCalledWith({type: 'requestFloatingPopup'});
    ports.onOpenChange(true);
    expect(setPopupOpen).toHaveBeenCalledWith(true);
    onHideMenuOpen();
    expect(mocks.closePopup).toHaveBeenCalledOnce();
    runtime.unmountFloatingBall();
    expect(mocks.closePopup).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it.each([
    {label: 'theme', patch: {theme: 'dark'}, closeCount: 0},
    {label: 'settings entry', patch: {floatingBallSettingsEntryVisible: false}, closeCount: 1},
    {label: 'resting margin', patch: {floatingBallDefaultMargin: 8}, closeCount: 1},
    {label: 'expanded margin', patch: {floatingBallPopoutMargin: 28}, closeCount: 1},
  ])('keeps the quick panel tied to its anchor on $label changes', async ({patch, closeCount}) => {
    const runtime = await import('@/src/features/floating-ball/content/runtime');
    mocks.createVueShadowUi.mockResolvedValue(ui());
    await runtime.mountFloatingBall({} as never);

    const {onSettingsClick} = mocks.createVueShadowUi.mock.calls[0][1].props;
    const button = document.createElement('button');
    onSettingsClick({isTrusted: true, currentTarget: button});
    expect(mocks.togglePopup).toHaveBeenCalledWith(button);

    const update = mocks.subscribeConfig.mock.calls[0][0];
    update({...mocks.config, ...patch});
    expect(mocks.closePopup).toHaveBeenCalledTimes(closeCount);
  });

  it('隔离设置、保存和挂载失败，并允许重试', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.createVueShadowUi
      .mockRejectedValueOnce(new Error('mount failed'))
      .mockResolvedValueOnce(ui({toggleTranslation: vi.fn()}));
    const runtime = await import('@/src/features/floating-ball/content/runtime');

    await expect(runtime.mountFloatingBall({} as never)).resolves.toBeNull();
    await expect(runtime.mountFloatingBall()).resolves.toEqual(expect.objectContaining({toggleTranslation: expect.any(Function)}));
    const [, options] = mocks.createVueShadowUi.mock.calls[1];

    mocks.togglePopup.mockRejectedValueOnce(new Error('settings failed'));
    mocks.requestConfigPatch.mockRejectedValueOnce(new Error('save failed'));
    options.props.onSettingsClick({isTrusted: true, currentTarget: document.createElement('button')});
    options.props.onPositionChanged('right', 0.8);
    mocks.isFullPageTranslationActive.mockReturnValueOnce(false);
    options.props.onTranslationToggle(true);
    await Promise.resolve();
    await Promise.resolve();

    expect(consoleError).toHaveBeenCalledWith('[FluentRead] 悬浮球挂载失败', expect.any(Error));
    expect(consoleError).toHaveBeenCalledWith('[FluentRead] 打开扩展快捷面板失败', expect.any(Error));
    expect(consoleError).toHaveBeenCalledWith('Failed to save config:', expect.any(Error));
    runtime.unmountFloatingBall();
    consoleError.mockRestore();
  });

  it('丢弃卸载或禁用后才到达的挂载结果', async () => {
    const pending = pendingUi();
    const staleUi = ui({toggleTranslation: vi.fn()});
    mocks.createVueShadowUi.mockReturnValue(pending.promise);
    const runtime = await import('@/src/features/floating-ball/content/runtime');

    const request = runtime.mountFloatingBall({} as never)!;
    expect(runtime.mountFloatingBall()).toBe(request);
    runtime.unmountFloatingBall();
    mocks.config.disableFloatingBall = true;
    pending.resolve(staleUi);

    await expect(request).resolves.toBeNull();
    expect(staleUi.remove).toHaveBeenCalledOnce();
  });

  it.each(['old-first','new-first'] as const)('reopens after enable-disable-enable while mounts resolve %s', async order => {
    const first=pendingUi(),second=pendingUi();const setPopupOpen=vi.fn();const stale=ui(),live=ui({setPopupOpen});
    const stopOld=vi.fn(),stopNew=vi.fn();mocks.subscribeMangaTranslation.mockReturnValueOnce(stopOld).mockReturnValueOnce(stopNew);
    mocks.createVueShadowUi.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const runtime=await import('@/src/features/floating-ball/content/runtime');
    vi.doMock('@/src/app/content/features',()=>({mountFloatingBall:runtime.mountFloatingBall,unmountFloatingBall:runtime.unmountFloatingBall}));
    const {createContentRuntimeMessageHandler}=await import('@/src/app/content/messageRuntime');
    const {config: liveConfig}=await import('@/src/services/config/store');
    const ctx = {} as never;
    const handler=createContentRuntimeMessageHandler(ctx,{
      isSiteDisabled:()=>false,
      updateSiteDisabled:async()=>undefined,
      reconcileFeatures:()=>{
        if (liveConfig.disableFloatingBall) runtime.unmountFloatingBall();
        else return runtime.mountFloatingBall(ctx);
      },
    } as never);
    try {
      const respond=vi.fn();
      handler({type:'toggleFloatingBall',isEnabled:true},{},respond);
      handler({type:'toggleFloatingBall',isEnabled:false},{},respond);
      handler({type:'toggleFloatingBall',isEnabled:true},{},respond);
      expect(mocks.createVueShadowUi).toHaveBeenCalledTimes(2);expect(stopOld).toHaveBeenCalledOnce();
      const current=runtime.mountFloatingBall();
      if(order==='old-first') {
        first.resolve(stale);await vi.waitFor(()=>expect(stale.remove).toHaveBeenCalledOnce());
        expect(runtime.mountFloatingBall()).toBe(current);second.resolve(live);await current;
      } else {
        second.resolve(live);await current;first.resolve(stale);
        await vi.waitFor(()=>expect(stale.remove).toHaveBeenCalledOnce());
      }
      runtime.setFloatingBallPopupOpen(true);expect(setPopupOpen).toHaveBeenCalledWith(true);expect(live.remove).not.toHaveBeenCalled();
      expect(stopOld).toHaveBeenCalledOnce();expect(stopNew).not.toHaveBeenCalled();
    } finally {runtime.unmountFloatingBall();vi.doUnmock('@/src/app/content/features');}
    expect(stopNew).toHaveBeenCalledOnce();
  });

  it('keeps the current mount owned when a canceled earlier mount fails late', async () => {
    const first=pendingUi(),second=pendingUi();const setPopupOpen=vi.fn();const live=ui({setPopupOpen});
    mocks.createVueShadowUi.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const consoleError=vi.spyOn(console,'error').mockImplementation(()=>undefined);
    const runtime=await import('@/src/features/floating-ball/content/runtime');
    try {
      const old=runtime.mountFloatingBall({} as never);runtime.unmountFloatingBall();const current=runtime.mountFloatingBall();
      first.reject(new Error('old mount failed'));await expect(old).resolves.toBeNull();
      expect(consoleError).toHaveBeenCalledWith('[FluentRead] 悬浮球挂载失败',expect.any(Error));
      expect(runtime.mountFloatingBall()).toBe(current);second.resolve(live);await current;
      runtime.setFloatingBallPopupOpen(true);expect(setPopupOpen).toHaveBeenCalledWith(true);expect(live.remove).not.toHaveBeenCalled();
    } finally {runtime.unmountFloatingBall();consoleError.mockRestore();}
  });

  it('does not let a synchronously reentered old creation replace the newer mount promise', async () => {
    const first=pendingUi(),second=pendingUi();const setPopupOpen=vi.fn();const stale=ui(),live=ui({setPopupOpen});
    const runtime=await import('@/src/features/floating-ball/content/runtime');const ctx={} as never;
    let newer:ReturnType<typeof runtime.mountFloatingBall>;
    mocks.createVueShadowUi.mockImplementationOnce(()=>{runtime.unmountFloatingBall();newer=runtime.mountFloatingBall(ctx);return first.promise;})
      .mockReturnValueOnce(second.promise);
    const older=runtime.mountFloatingBall(ctx);
    expect(mocks.createVueShadowUi).toHaveBeenCalledTimes(2);expect(runtime.mountFloatingBall()).toBe(newer!);
    first.resolve(stale);await older;expect(stale.remove).toHaveBeenCalledOnce();expect(runtime.mountFloatingBall()).toBe(newer!);
    second.resolve(live);await newer!;runtime.setFloatingBallPopupOpen(true);expect(setPopupOpen).toHaveBeenCalledWith(true);runtime.unmountFloatingBall();
  });

  it('keeps the newer presentation when a superseded creation fails synchronously', async () => {
    const live = ui({toggleTranslation: vi.fn()});
    const runtime = await import('@/src/features/floating-ball/content/runtime');
    const context = {} as never;
    const error = new Error('superseded creation failed');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let current: ReturnType<typeof runtime.mountFloatingBall>;
    mocks.createVueShadowUi.mockImplementationOnce(() => {
      runtime.unmountFloatingBall();
      current = runtime.mountFloatingBall(context);
      throw error;
    }).mockResolvedValueOnce(live);
    try {
      await expect(runtime.mountFloatingBall(context)).resolves.toBeNull();
      await current!;
      expect(consoleError).toHaveBeenCalledExactlyOnceWith('[FluentRead] 悬浮球挂载失败', error);
      const {presentation} = mocks.createVueShadowUi.mock.calls[1][1].props;
      mocks.subscribeConfig.mock.calls[0][0]({...mocks.config, floatingBallCompact: true});
      expect(presentation.compact).toBe(true);
      expect(live.remove).not.toHaveBeenCalled();
    } finally {
      runtime.unmountFloatingBall();
      consoleError.mockRestore();
    }
  });

  it('bounds synchronously reentered creation and resumes the latest intent when a slot frees', async () => {
    const first=pendingUi(),second=pendingUi(),third=pendingUi();
    const runtime=await import('@/src/features/floating-ball/content/runtime');const ctx={} as never;
    const reenter=(pending:ReturnType<typeof pendingUi>)=>{runtime.unmountFloatingBall();runtime.mountFloatingBall(ctx);return pending.promise;};
    mocks.createVueShadowUi.mockImplementationOnce(()=>reenter(first)).mockImplementationOnce(()=>reenter(second)).mockReturnValueOnce(third.promise);
    const older=runtime.mountFloatingBall(ctx);expect(mocks.createVueShadowUi).toHaveBeenCalledTimes(2);
    expect(mocks.showPageNotice).toHaveBeenCalledOnce();const stale=ui();first.resolve(stale);await older;
    await vi.waitFor(()=>expect(mocks.createVueShadowUi).toHaveBeenCalledTimes(3));
    const setPopupOpen=vi.fn();const live=ui({setPopupOpen});third.resolve(live);await vi.waitFor(()=>{runtime.setFloatingBallPopupOpen(true);expect(setPopupOpen).toHaveBeenCalledWith(true);});
    const other=ui();second.resolve(other);await vi.waitFor(()=>expect(other.remove).toHaveBeenCalledOnce());runtime.unmountFloatingBall();
  });

  it.each(['getURL','create'] as const)('cleans synchronous %s failures without consuming mount slots', async failure => {
    const stopFirst=vi.fn(),stopSecond=vi.fn(),stopLive=vi.fn();
    mocks.subscribeMangaTranslation.mockReturnValueOnce(stopFirst).mockReturnValueOnce(stopSecond).mockReturnValueOnce(stopLive);
    const error=new Error('context unavailable');
    if(failure==='getURL')mocks.getURL.mockImplementationOnce(()=>{throw error;}).mockImplementationOnce(()=>{throw error;});
    else mocks.createVueShadowUi.mockImplementationOnce(()=>{throw error;}).mockImplementationOnce(()=>{throw error;});
    const setPopupOpen=vi.fn();const live=ui({setPopupOpen});mocks.createVueShadowUi.mockResolvedValue(live);
    const consoleError=vi.spyOn(console,'error').mockImplementation(()=>undefined);
    const runtime=await import('@/src/features/floating-ball/content/runtime');
    try {
      await expect(runtime.mountFloatingBall({} as never)).resolves.toBeNull();
      await expect(runtime.mountFloatingBall()).resolves.toBeNull();
      expect(stopFirst).toHaveBeenCalledOnce();expect(stopSecond).toHaveBeenCalledOnce();
      await runtime.mountFloatingBall();runtime.setFloatingBallPopupOpen(true);expect(setPopupOpen).toHaveBeenCalledWith(true);
      expect(mocks.showPageNotice).not.toHaveBeenCalled();expect(consoleError).toHaveBeenCalledTimes(2);
    } finally {runtime.unmountFloatingBall();consoleError.mockRestore();}
    expect(stopLive).toHaveBeenCalledOnce();
  });

  it('bounds hung WXT creations during rapid toggles and retries only the latest enabled request', async () => {
    const first=pendingUi(),second=pendingUi(),third=pendingUi();
    mocks.createVueShadowUi.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise);
    const runtime=await import('@/src/features/floating-ball/content/runtime');
    const ctx={} as never;
    for(let i=0;i<100;i++) {mocks.config.disableFloatingBall=false;runtime.mountFloatingBall(ctx);mocks.config.disableFloatingBall=true;runtime.unmountFloatingBall();}
    mocks.showPageNotice.mockClear();mocks.config.disableFloatingBall=false;const waiting=runtime.mountFloatingBall(ctx);expect(runtime.mountFloatingBall(ctx)).toBe(waiting);
    expect(mocks.createVueShadowUi).toHaveBeenCalledTimes(2);
    expect(mocks.showPageNotice).toHaveBeenCalledOnce();
    expect(mocks.showPageNotice).toHaveBeenCalledWith(expect.stringContaining('刷新'), 'error', expect.objectContaining({key:'floating-ball-mount-wait'}));
    const setPopupOpen=vi.fn();const staleFirst=ui(),staleSecond=ui(),live=ui({setPopupOpen});
    first.resolve(staleFirst);await vi.waitFor(()=>expect(mocks.createVueShadowUi).toHaveBeenCalledTimes(3));
    third.resolve(live);await vi.waitFor(()=>{runtime.setFloatingBallPopupOpen(true);expect(setPopupOpen).toHaveBeenCalledWith(true);});
    // 被限流的调用等到重试完成才结算，registry 不会把它记为挂载失败。
    await expect(waiting).resolves.not.toBeNull();
    expect(mocks.dismissPageNotice).toHaveBeenCalledWith('floating-ball-mount-wait');
    second.resolve(staleSecond);await vi.waitFor(()=>expect(staleSecond.remove).toHaveBeenCalledOnce());
    expect(staleFirst.remove).toHaveBeenCalledOnce();expect(live.remove).not.toHaveBeenCalled();runtime.unmountFloatingBall();
  });

  it.each(['show','listen'] as const)('keeps the pending retry and logs an error when the notice %s fails', async failure => {
    const first=pendingUi(),second=pendingUi(),third=pendingUi();
    mocks.createVueShadowUi.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise);
    const consoleError=vi.spyOn(console,'error').mockImplementation(()=>undefined);
    const runtime=await import('@/src/features/floating-ball/content/runtime');const ctx={} as never;
    try {
      runtime.mountFloatingBall(ctx);runtime.unmountFloatingBall();runtime.mountFloatingBall(ctx);runtime.unmountFloatingBall();
      if(failure==='show')mocks.showPageNotice.mockImplementationOnce(()=>{throw new Error('notice unavailable');});
      else {Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});vi.spyOn(document,'addEventListener').mockImplementationOnce(()=>{throw new Error('listener unavailable');});}
      runtime.mountFloatingBall(ctx);
      expect(consoleError).toHaveBeenCalledWith('[FluentRead] 悬浮球恢复提示失败',expect.any(Error));
      const setPopupOpen=vi.fn();const stale=ui(),live=ui({setPopupOpen});first.resolve(stale);
      await vi.waitFor(()=>expect(mocks.createVueShadowUi).toHaveBeenCalledTimes(3));third.resolve(live);
      await vi.waitFor(()=>{runtime.setFloatingBallPopupOpen(true);expect(setPopupOpen).toHaveBeenCalledWith(true);});
      const old=ui();second.resolve(old);await vi.waitFor(()=>expect(old.remove).toHaveBeenCalledOnce());
    } finally {runtime.unmountFloatingBall();vi.restoreAllMocks();}
  });

  it('does not retry a delayed mount after the user disables the feature', async () => {
    const first=pendingUi(),second=pendingUi();
    mocks.createVueShadowUi.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const runtime=await import('@/src/features/floating-ball/content/runtime');const ctx={} as never;
    runtime.mountFloatingBall(ctx);runtime.unmountFloatingBall();runtime.mountFloatingBall(ctx);runtime.unmountFloatingBall();
    const waiting=runtime.mountFloatingBall(ctx);mocks.config.disableFloatingBall=true;runtime.unmountFloatingBall();
    await expect(waiting).resolves.toBeNull();
    const old=ui();first.resolve(old);await vi.waitFor(()=>expect(old.remove).toHaveBeenCalledOnce());
    expect(mocks.createVueShadowUi).toHaveBeenCalledTimes(2);second.resolve(ui());await second.promise;
  });

  it('does not restart a delayed mount while the entire extension is off', async () => {
    const first=pendingUi(),second=pendingUi(),third=pendingUi();
    mocks.createVueShadowUi.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise);
    const runtime=await import('@/src/features/floating-ball/content/runtime');const ctx={} as never;
    runtime.mountFloatingBall(ctx);runtime.unmountFloatingBall();runtime.mountFloatingBall(ctx);runtime.unmountFloatingBall();runtime.mountFloatingBall(ctx);
    mocks.config.on=false;const old=ui();first.resolve(old);await vi.waitFor(()=>expect(old.remove).toHaveBeenCalledOnce());
    expect(mocks.createVueShadowUi).toHaveBeenCalledTimes(2);mocks.config.on=true;
    const current=runtime.mountFloatingBall(ctx);expect(mocks.createVueShadowUi).toHaveBeenCalledTimes(3);
    const setPopupOpen=vi.fn();const live=ui({setPopupOpen});third.resolve(live);await current;
    runtime.setFloatingBallPopupOpen(true);expect(setPopupOpen).toHaveBeenCalledWith(true);const older=ui();second.resolve(older);
    await vi.waitFor(()=>expect(older.remove).toHaveBeenCalledOnce());runtime.unmountFloatingBall();
  });

  it.each(['show','disable','off','fail'] as const)('defers the bounded-mount recovery notice until visible and handles %s', async mode => {
    Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});
    const first=pendingUi(),second=pendingUi();
    mocks.createVueShadowUi.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const runtime=await import('@/src/features/floating-ball/content/runtime');const ctx={} as never;
    runtime.mountFloatingBall(ctx);runtime.unmountFloatingBall();runtime.mountFloatingBall(ctx);runtime.unmountFloatingBall();runtime.mountFloatingBall(ctx);
    expect(mocks.showPageNotice).not.toHaveBeenCalled();document.dispatchEvent(new Event('visibilitychange'));
    expect(mocks.showPageNotice).not.toHaveBeenCalled();
    if(mode==='disable'){mocks.config.disableFloatingBall=true;runtime.unmountFloatingBall();}
    if(mode==='off')Object.assign(mocks.config,{on:false});
    const consoleError=mode==='fail'?vi.spyOn(console,'error').mockImplementation(()=>undefined):undefined;
    if(mode==='fail')mocks.showPageNotice.mockImplementationOnce(()=>{throw new Error('notice unavailable');});
    Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});
    document.dispatchEvent(new Event('visibilitychange'));document.dispatchEvent(new Event('visibilitychange'));
    expect(mocks.showPageNotice).toHaveBeenCalledTimes(mode==='show'||mode==='fail'?1:0);
    if(mode==='fail')expect(consoleError).toHaveBeenCalledWith('[FluentRead] 悬浮球恢复提示失败',expect.any(Error));
    runtime.unmountFloatingBall();const one=ui(),two=ui();first.resolve(one);second.resolve(two);
    await vi.waitFor(()=>{expect(one.remove).toHaveBeenCalledOnce();expect(two.remove).toHaveBeenCalledOnce();});
    if(mode==='off')Object.assign(mocks.config,{on:true});
    consoleError?.mockRestore();
  });

  it.each(['mount','unmount'] as const)('preserves floating ball ownership if notice dismissal fails during %s', async phase => {
    const setPopupOpen=vi.fn();const live=ui({setPopupOpen});mocks.createVueShadowUi.mockResolvedValue(live);
    const runtime=await import('@/src/features/floating-ball/content/runtime');const consoleError=vi.spyOn(console,'error').mockImplementation(()=>undefined);
    try {
      if(phase==='mount')mocks.dismissPageNotice.mockImplementationOnce(()=>{throw new Error('dismiss failed');});
      await runtime.mountFloatingBall({} as never);runtime.setFloatingBallPopupOpen(true);expect(setPopupOpen).toHaveBeenCalledWith(true);
      if(phase==='unmount')mocks.dismissPageNotice.mockImplementationOnce(()=>{throw new Error('dismiss failed');});
      runtime.unmountFloatingBall();expect(live.remove).toHaveBeenCalledOnce();
      expect(consoleError).toHaveBeenCalledWith('[FluentRead] 悬浮球恢复提示清理失败',expect.any(Error));
    } finally {runtime.unmountFloatingBall();consoleError.mockRestore();}
  });

  it('invalidates a visibility callback even if removing its listener throws', async () => {
    Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});
    const first=pendingUi(),second=pendingUi();mocks.createVueShadowUi.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const runtime=await import('@/src/features/floating-ball/content/runtime');const ctx={} as never;
    const consoleError=vi.spyOn(console,'error').mockImplementation(()=>undefined);
    try {
      runtime.mountFloatingBall(ctx);runtime.unmountFloatingBall();runtime.mountFloatingBall(ctx);runtime.unmountFloatingBall();runtime.mountFloatingBall(ctx);
      vi.spyOn(document,'removeEventListener').mockImplementationOnce(()=>{throw new Error('remove failed');});runtime.unmountFloatingBall();
      Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});document.dispatchEvent(new Event('visibilitychange'));
      expect(mocks.showPageNotice).not.toHaveBeenCalled();expect(consoleError).toHaveBeenCalledWith('[FluentRead] 悬浮球恢复提示清理失败',expect.any(Error));
      const one=ui(),two=ui();first.resolve(one);second.resolve(two);await vi.waitFor(()=>{expect(one.remove).toHaveBeenCalledOnce();expect(two.remove).toHaveBeenCalledOnce();});
    } finally {runtime.unmountFloatingBall();vi.restoreAllMocks();}
  });

  it('detaches previous hidden visibility listener when throttled mount notice is announced again', async () => {
    Object.defineProperty(document, 'visibilityState', {configurable: true, value: 'hidden'});
    const first = pendingUi(), second = pendingUi(), third = pendingUi();
    mocks.createVueShadowUi
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(third.promise);
    const addSpy = vi.spyOn(document, 'addEventListener');
    const removeSpy = vi.spyOn(document, 'removeEventListener');
    const runtime = await import('@/src/features/floating-ball/content/runtime');
    const ctx = {} as never;
    try {
      // Two in-flight mounts -> third triggers throttled hidden notice (registers visibilitychange #1)
      runtime.mountFloatingBall(ctx); runtime.unmountFloatingBall();
      runtime.mountFloatingBall(ctx); runtime.unmountFloatingBall();
      runtime.mountFloatingBall(ctx);
      // Resolve first while still hidden -> retry starts third (unfinishedMounts back to 2), unmount & re-mount triggers second hidden notice
      const one = ui(); first.resolve(one);
      await vi.waitFor(() => expect(one.remove).toHaveBeenCalledOnce());
      runtime.unmountFloatingBall();
      runtime.mountFloatingBall(ctx);
      const visibilityAdds = addSpy.mock.calls.filter(([type]) => type === 'visibilitychange').length;
      const visibilityRemoves = removeSpy.mock.calls.filter(([type]) => type === 'visibilitychange').length;
      expect(visibilityAdds).toBeGreaterThanOrEqual(2);
      expect(visibilityRemoves).toBeGreaterThanOrEqual(visibilityAdds - 1);
      Object.defineProperty(document, 'visibilityState', {configurable: true, value: 'visible'});
      document.dispatchEvent(new Event('visibilitychange'));
      expect(mocks.showPageNotice).toHaveBeenCalledTimes(1);
    } finally {
      runtime.unmountFloatingBall();
      const two = ui(), three = ui(); second.resolve(two); third.resolve(three);
      await vi.waitFor(() => { expect(two.remove).toHaveBeenCalledOnce(); expect(three.remove).toHaveBeenCalledOnce(); });
      vi.restoreAllMocks();
    }
  });

  it('没有 exposed instance 时仍防止重复挂载并可完整清理', async () => {
    const mountedUi = {
      remove: vi.fn(),
      shadowHost: document.createElement('div'),
      uiContainer: document.createElement('body'),
    };
    document.documentElement.append(mountedUi.shadowHost);
    mocks.createVueShadowUi.mockResolvedValue(mountedUi);
    const runtime = await import('@/src/features/floating-ball/content/runtime');

    await expect(runtime.mountFloatingBall({} as never)).resolves.toBeNull();
    expect(runtime.mountFloatingBall()).toBeNull();
    expect(mocks.createVueShadowUi).toHaveBeenCalledOnce();
    runtime.unmountFloatingBall();
    expect(mountedUi.remove).toHaveBeenCalledOnce();
  });
  it('reconciles a removed floating-ball host through the actual registry, releasing old subscriptions and callbacks', async () => {
    const {createContentFeatureRegistry} = await import('@/src/app/content/featureRegistry');
    const runtime = await import('@/src/features/floating-ball/content/runtime');
    const first = ui({setTranslationState: vi.fn(), setTranslationStatus: vi.fn(), setPosition: vi.fn()});
    const secondInstance = {setTranslationState: vi.fn(), setTranslationStatus: vi.fn(), setPosition: vi.fn()}, second = ui(secondInstance);
    const id = 'fluent-read-floating-ball-container';
    mocks.createVueShadowUi.mockImplementationOnce(async () => {first.shadowHost.id = id; return first;})
      .mockImplementationOnce(async () => {second.shadowHost.id = id; return second;});
    const context = {isInvalid: false} as never, activation = new AbortController();
    const registry = createContentFeatureRegistry([{id: 'floating-ball', isEnabled: () => true, mount: () => runtime.mountFloatingBall(context),
      unmount: runtime.unmountFloatingBall, isMounted: () => Boolean(document.getElementById(id))}]);
    await registry.mountEnabled({ctx: context, signal: activation.signal, isCurrent: () => true});
    const staleProgress = mocks.subscribeFullPageTranslationProgress.mock.calls[0][0], staleStatus = mocks.subscribeTranslationToolbarStatus.mock.calls[0][0], staleConfig = mocks.subscribeConfig.mock.calls[0][0];
    document.body.replaceWith(document.createElement('body')); await registry.reconcileEnabled(); expect(mocks.createVueShadowUi).toHaveBeenCalledOnce();
    first.shadowHost.remove(); await expect(registry.reconcileEnabled()).resolves.toEqual([{id: 'floating-ball', status: 'mounted'}]);
    expect(document.getElementById(id)).toBe(second.shadowHost); expect(first.remove).toHaveBeenCalledOnce();
    for (const unsubscribe of [mocks.unsubscribeMangaTranslation, mocks.unsubscribeFullPageTranslationProgress, mocks.unsubscribeTranslationToolbarStatus, mocks.unsubscribeConfig]) expect(unsubscribe).toHaveBeenCalledOnce();
    staleProgress({active: true}); staleStatus('error'); staleConfig({...mocks.config, floatingBallPosition: 'left'});
    expect(secondInstance.setTranslationState).not.toHaveBeenCalled(); expect(secondInstance.setTranslationStatus).not.toHaveBeenCalled(); expect(secondInstance.setPosition).not.toHaveBeenCalled();
    mocks.subscribeFullPageTranslationProgress.mock.calls[1][0]({active: true}); expect(secondInstance.setTranslationState).toHaveBeenCalledWith(true);
    registry.unmountAll(); expect(second.remove).toHaveBeenCalledOnce(); expect(mocks.restoreOriginalContent).not.toHaveBeenCalled();
  });
  it('rejects a late replacement mount after deactivation and lets the next registry activation recover', async () => {
    const {createContentFeatureRegistry} = await import('@/src/app/content/featureRegistry');
    const runtime = await import('@/src/features/floating-ball/content/runtime'), pending = pendingUi(), id = 'fluent-read-floating-ball-container';
    const first = ui(), late = ui(), fresh = ui(), context = {isInvalid: false} as never, old = new AbortController();
    mocks.createVueShadowUi.mockImplementationOnce(async () => {first.shadowHost.id = id; return first;}).mockReturnValueOnce(pending.promise)
      .mockImplementationOnce(async () => {fresh.shadowHost.id = id; return fresh;});
    const feature = {id: 'floating-ball', isEnabled: () => true, mount: () => runtime.mountFloatingBall(context), unmount: runtime.unmountFloatingBall, isMounted: () => Boolean(document.getElementById(id))};
    const registry = createContentFeatureRegistry([feature]); await registry.mountEnabled({ctx: context, signal: old.signal, isCurrent: () => !old.signal.aborted});
    first.shadowHost.remove(); const replacing = registry.reconcileEnabled(); await Promise.resolve(); await Promise.resolve();
    expect(mocks.createVueShadowUi).toHaveBeenCalledTimes(2); old.abort(); registry.unmountAll();
    const next = createContentFeatureRegistry([feature]), activating = next.mountEnabled({ctx: context, signal: new AbortController().signal, isCurrent: () => true});
    late.shadowHost.id = id; pending.resolve(late);
    await expect(replacing).resolves.toEqual([{id: 'floating-ball', status: 'skipped'}]);
    await expect(activating).resolves.toEqual([{id: 'floating-ball', status: 'mounted'}]);
    expect(first.remove).toHaveBeenCalledOnce(); expect(late.remove).toHaveBeenCalledOnce(); expect(document.getElementById(id)).toBe(fresh.shadowHost); expect(mocks.createVueShadowUi).toHaveBeenCalledTimes(3);
    next.unmountAll(); expect(fresh.remove).toHaveBeenCalledOnce();
  });
  it.each(['disabled', 'invalid-context'] as const)('cleans detached ownership without recreating it when %s', async reason => {
    const runtime = await import('@/src/features/floating-ball/content/runtime'), mounted = ui(), context = {isInvalid: false};
    mocks.createVueShadowUi.mockResolvedValue(mounted); await runtime.mountFloatingBall(context as never); mounted.shadowHost.remove();
    if (reason === 'disabled') mocks.config.disableFloatingBall = true; else context.isInvalid = true;
    await runtime.mountFloatingBall(context as never); expect(mounted.remove).toHaveBeenCalledOnce(); expect(mocks.createVueShadowUi).toHaveBeenCalledOnce();
    expect(mocks.unsubscribeConfig).toHaveBeenCalledOnce(); runtime.unmountFloatingBall();
  });

  it('悬浮球快捷切换双语/仅译文遵守可信点击、站点仅译文锁定、配置同步与保存失败反馈', async () => {
    vi.stubGlobal('location', {href: 'https://docs.example.com/guide'});
    vi.stubGlobal('navigator', {platform: 'MacIntel', userAgent: ''});
    const mounted = ui();
    mocks.createVueShadowUi.mockResolvedValue(mounted);
    const context = {isInvalid: false};
    const runtime = await import('@/src/features/floating-ball/content/runtime');
    await runtime.mountFloatingBall(context as never);
    const props = mocks.createVueShadowUi.mock.calls[0][1].props;
    const onConfigChange = mocks.subscribeConfig.mock.calls[0][0];

    expect(props.displayMode).toEqual({mode: 'bilingual', locked: false});
    expect(props.commandPaletteShortcut).toBe('Option+K');
    expect(props.commandPaletteState.available).toBe(true);

    // 伪造点击不得修改配置
    await props.onDisplayModeToggle({isTrusted: false});
    expect(mocks.requestConfigPatch).not.toHaveBeenCalled();

    // 可信点击从双语切换为仅译文（0），再切回双语（1）
    props.onDisplayModeToggle({isTrusted: true});
    await vi.waitFor(() => expect(mocks.requestConfigPatch).toHaveBeenLastCalledWith({display: 0}, expect.any(Function)));
    onConfigChange({...mocks.config, display: 0});
    expect(props.displayMode).toEqual({mode: 'single', locked: false});

    props.onDisplayModeToggle({isTrusted: true});
    await vi.waitFor(() => expect(mocks.requestConfigPatch).toHaveBeenLastCalledWith({display: 1}, expect.any(Function)));
    onConfigChange({...mocks.config, display: 1});
    expect(props.displayMode).toEqual({mode: 'bilingual', locked: false});

    // 保存失败时输出日志并展示页面错误提示；上下文失效时不弹窗
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.requestConfigPatch.mockRejectedValueOnce(new Error('save failed'));
    props.onDisplayModeToggle({isTrusted: true});
    await vi.waitFor(() => expect(mocks.showPageNotice).toHaveBeenCalledWith(
      '显示模式切换失败，请稍后重试',
      'error',
    ));
    mocks.showPageNotice.mockClear();
    context.isInvalid = true;
    mocks.requestConfigPatch.mockRejectedValueOnce(new Error('save failed invalid'));
    props.onDisplayModeToggle({isTrusted: true});
    await vi.waitFor(() => expect(consoleError).toHaveBeenCalledTimes(2));
    expect(mocks.showPageNotice).not.toHaveBeenCalled();
    context.isInvalid = false;
    consoleError.mockRestore();

    // 站点列入 translationOnlyDomains 时锁定为仅译文并阻止写入
    mocks.config.translationOnlyDomains = ['example.com'];
    onConfigChange({...mocks.config, translationOnlyDomains: ['example.com']});
    expect(props.displayMode).toEqual({mode: 'single', locked: true});
    mocks.requestConfigPatch.mockClear();
    props.onDisplayModeToggle({isTrusted: true});
    await Promise.resolve();
    expect(mocks.requestConfigPatch).not.toHaveBeenCalled();
    runtime.unmountFloatingBall();
  });

  it('悬浮球命令面板入口遵守可信点击、开关配置、挂载门禁、平台快捷键与异常捕获', async () => {
    vi.stubGlobal('navigator', {platform: 'Win32', userAgent: ''});
    const mounted = ui();
    mocks.createVueShadowUi.mockResolvedValue(mounted);
    const runtime = await import('@/src/features/floating-ball/content/runtime');
    await runtime.mountFloatingBall({isInvalid: false} as never);
    const props = mocks.createVueShadowUi.mock.calls[0][1].props;
    const onConfigChange = mocks.subscribeConfig.mock.calls[0][0];

    expect(props.commandPaletteShortcut).toBe('Alt+K');
    expect(props.commandPaletteState.available).toBe(true);

    // 伪造点击、未挂载或已禁用均不调用 openCommandPalette
    props.onCommandPaletteClick({isTrusted: false});
    mocks.isCommandPaletteMounted.mockReturnValueOnce(false);
    props.onCommandPaletteClick({isTrusted: true});
    expect(mocks.openCommandPalette).not.toHaveBeenCalled();

    // 可信点击正常唤起命令面板
    props.onCommandPaletteClick({isTrusted: true});
    expect(mocks.openCommandPalette).toHaveBeenCalledOnce();

    // openCommandPalette 异步拒绝时记录错误不抛出未处理异常
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.openCommandPalette.mockRejectedValueOnce(new Error('palette boom'));
    props.onCommandPaletteClick({isTrusted: true});
    await vi.waitFor(() => expect(consoleError).toHaveBeenCalledWith('[FluentRead] 打开命令面板失败', expect.any(Error)));
    consoleError.mockRestore();

    // 关闭 commandPaletteEnabled 后入口隐藏且点击无效
    mocks.config.commandPaletteEnabled = false;
    onConfigChange({...mocks.config, commandPaletteEnabled: false});
    expect(props.commandPaletteState.available).toBe(false);
    mocks.openCommandPalette.mockClear();
    props.onCommandPaletteClick({isTrusted: true});
    expect(mocks.openCommandPalette).not.toHaveBeenCalled();
    runtime.unmountFloatingBall();

    // 遵循自定义命令面板快捷键配置、跨平台名称及 userscript 环境禁用状态
    vi.stubGlobal('navigator', {platform: 'MacIntel', userAgent: ''});
    mocks.config.commandPaletteEnabled = true;
    mocks.config.commandPaletteHotkey = 'custom';
    mocks.config.customCommandPaletteHotkey = 'Ctrl+Shift+P';
    await runtime.mountFloatingBall({isInvalid: false} as never);
    expect(mocks.createVueShadowUi.mock.calls[1][1].props.commandPaletteShortcut).toBe('Control+Shift+P');
    runtime.unmountFloatingBall();

    vi.stubGlobal('navigator', {platform: '', userAgent: ''});
    mocks.config.commandPaletteHotkey = 'Alt+P';
    mocks.config.customCommandPaletteHotkey = '';
    await runtime.mountFloatingBall({isInvalid: false} as never);
    expect(mocks.createVueShadowUi.mock.calls[2][1].props.commandPaletteShortcut).toBe('Alt+P');
    runtime.unmountFloatingBall();

    vi.stubGlobal('navigator', undefined);
    mocks.config.commandPaletteHotkey = 'Alt+K';
    vi.stubEnv('BROWSER', 'userscript');
    await runtime.mountFloatingBall({isInvalid: false} as never);
    const userscriptProps = mocks.createVueShadowUi.mock.calls[3][1].props;
    expect(userscriptProps.commandPaletteShortcut).toBe('Alt+K');
    expect(userscriptProps.commandPaletteState.available).toBe(false);
    runtime.unmountFloatingBall();
  });
});

describe('全文翻译进度面板 content runtime', () => {
  async function loadProgressPanelRuntime(activate = true) {
    const progress = await import('@/src/features/full-page-translation/progress');
    const runtime = await import('@/src/features/full-page-translation/content/progressPanel');
    const sessionId = activate ? progress.startFullPageTranslationProgress() : 0;
    return {
      runtime,
      progress,
      finish: (id = sessionId) => {
        if (id > 0) progress.finishFullPageTranslationProgress(id);
      },
    };
  }

  async function primeProgressPanelComponent(runtime: Awaited<ReturnType<typeof loadProgressPanelRuntime>>['runtime']) {
    const warmup = ui({panel: 'warmup'});
    mocks.createVueShadowUi.mockResolvedValueOnce(warmup);
    await runtime.mountTranslationProgressPanel({isInvalid: false} as never);
    runtime.unmountTranslationProgressPanel();
    mocks.createVueShadowUi.mockClear();
  }

  it('空闲页面仅建立轻量进度订阅不创建 Shadow UI，进入活跃翻译后按需挂载且卸载幂等', async () => {
    const {runtime, progress} = await loadProgressPanelRuntime(false);
    expect(runtime.isTranslationProgressPanelMounted()).toBe(false);
    expect(runtime.mountTranslationProgressPanel()).toBeUndefined();
    mocks.config.on = false;
    expect(runtime.mountTranslationProgressPanel({} as never)).toBeNull();
    expect(runtime.isTranslationProgressPanelMounted()).toBe(false);
    expect(mocks.createVueShadowUi).not.toHaveBeenCalled();
    mocks.config.on = true;

    // 默认关闭常规进度面板时：空闲与健康无错翻译零 Shadow UI，出现失败自动挂载恢复条
    mocks.config.translationProgressPanelEnabled = false;
    const failureMountedUi = ui({panel: 'failure-only'});
    mocks.createVueShadowUi.mockResolvedValueOnce(failureMountedUi);
    expect(runtime.mountTranslationProgressPanel({isInvalid: false} as never)).toBeNull();
    expect(runtime.isTranslationProgressPanelMounted()).toBe(true);
    expect(mocks.createVueShadowUi).not.toHaveBeenCalled();
    const silentSession = progress.startFullPageTranslationProgress();
    progress.updateFullPageTranslationProgress(silentSession, {running: 2, queued: 1, offscreen: 3});
    await Promise.resolve();
    expect(mocks.createVueShadowUi).not.toHaveBeenCalled();
    progress.updateFullPageTranslationProgress(silentSession, {
      running: 0,
      queued: 0,
      offscreen: 0,
      completed: 2,
      failed: 1,
      retryable: 1,
      failureReason: 'rate-limit',
    });
    await vi.waitFor(() => expect(mocks.createVueShadowUi).toHaveBeenCalledOnce());
    runtime.unmountTranslationProgressPanel();
    expect(failureMountedUi.remove).toHaveBeenCalledOnce();
    progress.finishFullPageTranslationProgress(silentSession);
    mocks.createVueShadowUi.mockClear();

    // 空闲页面启用后：只挂载内存订阅，不提前创建 Shadow Root
    mocks.config.translationProgressPanelEnabled = true;
    const mountedUi = ui({panel: true});
    mocks.createVueShadowUi.mockResolvedValue(mountedUi);
    expect(runtime.mountTranslationProgressPanel({isInvalid: false} as never)).toBeNull();
    expect(runtime.isTranslationProgressPanelMounted()).toBe(true);
    expect(mocks.createVueShadowUi).not.toHaveBeenCalled();

    // 卸载后再进入活跃翻译，不会触发迟到挂载
    runtime.unmountTranslationProgressPanel();
    expect(runtime.isTranslationProgressPanelMounted()).toBe(false);
    const ignoredSession = progress.startFullPageTranslationProgress();
    await Promise.resolve();
    expect(mocks.createVueShadowUi).not.toHaveBeenCalled();
    progress.finishFullPageTranslationProgress(ignoredSession);

    // 重新启用并保持空闲，首次触发活跃翻译时才动态导入并创建 Shadow UI
    expect(runtime.mountTranslationProgressPanel({isInvalid: false} as never)).toBeNull();
    expect(mocks.createVueShadowUi).not.toHaveBeenCalled();
    const activeSession = progress.startFullPageTranslationProgress();
    await vi.waitFor(() => expect(mocks.createVueShadowUi).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      name: 'fluent-read-translation-progress-ui',
      hostId: 'fluent-read-translation-status-container',
      zIndex: 2_147_483_645,
    })));
    await vi.waitFor(() => expect(runtime.mountTranslationProgressPanel()).toBeNull());
    expect(runtime.isTranslationProgressPanelMounted()).toBe(true);

    // 宿主从文档脱离时 isTranslationProgressPanelMounted 返回 false
    mountedUi.shadowHost.remove();
    expect(runtime.isTranslationProgressPanelMounted()).toBe(false);

    runtime.unmountTranslationProgressPanel();
    runtime.unmountTranslationProgressPanel();
    expect(mountedUi.remove).toHaveBeenCalledOnce();
    progress.finishFullPageTranslationProgress(activeSession);
  });

  it('首次动态导入面板组件期间卸载时，导入完成后不再创建 Shadow UI', async () => {
    const {runtime, finish} = await loadProgressPanelRuntime(true);
    const request = runtime.mountTranslationProgressPanel({isInvalid: false} as never)!;
    runtime.unmountTranslationProgressPanel();
    await expect(request).resolves.toBeNull();
    expect(mocks.createVueShadowUi).not.toHaveBeenCalled();
    finish();
  });

  it('挂载失败时降级为无面板并允许重试', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.createVueShadowUi
      .mockRejectedValueOnce(new Error('panel failed'))
      .mockResolvedValueOnce(ui({panel: true}));
    const {runtime, finish} = await loadProgressPanelRuntime(true);

    await expect(runtime.mountTranslationProgressPanel({} as never)).resolves.toBeNull();
    await expect(runtime.mountTranslationProgressPanel()).resolves.toEqual({panel: true});
    expect(consoleError).toHaveBeenCalledWith('[FluentRead] 翻译进度面板挂载失败', expect.any(Error));
    runtime.unmountTranslationProgressPanel();
    finish();
    consoleError.mockRestore();
  });

  it('关闭功能时移除迟到面板，且不重试', async () => {
    const pending = pendingUi();
    const staleUi = ui({panel: true});
    const {runtime, finish} = await loadProgressPanelRuntime(true);
    await primeProgressPanelComponent(runtime);
    mocks.createVueShadowUi.mockReturnValue(pending.promise);

    const request = runtime.mountTranslationProgressPanel({} as never)!;
    mocks.config.translationProgressPanelEnabled = false;
    pending.resolve(staleUi);

    await expect(request).resolves.toBeNull();
    expect(staleUi.remove).toHaveBeenCalledOnce();
    expect(mocks.createVueShadowUi).toHaveBeenCalledOnce();
    finish();
  });

  it('快速关闭再开启时丢弃旧请求并补发最终挂载', async () => {
    const pending = pendingUi();
    const staleUi = ui({panel: 'stale'});
    const currentUi = ui({panel: 'current'});
    const {runtime, finish} = await loadProgressPanelRuntime(true);
    await primeProgressPanelComponent(runtime);
    mocks.createVueShadowUi.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(currentUi);

    const request = runtime.mountTranslationProgressPanel({} as never)!;
    runtime.unmountTranslationProgressPanel();
    mocks.config.translationProgressPanelEnabled = true;
    const fresh = runtime.mountTranslationProgressPanel();
    expect(fresh).not.toBe(request);
    await expect(fresh).resolves.toEqual({panel: 'current'});
    pending.resolve(staleUi);
    await expect(request).resolves.toBeNull();
    expect(mocks.createVueShadowUi).toHaveBeenCalledTimes(2);

    expect(staleUi.remove).toHaveBeenCalledOnce();
    runtime.unmountTranslationProgressPanel();
    expect(currentUi.remove).toHaveBeenCalledOnce();
    finish();
  });

  it('reopens a progress panel without waiting for an old rejected mount', async () => {
    const pending = pendingUi(); const current = ui({panel: 'current'});
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const {runtime, finish} = await loadProgressPanelRuntime(true);
    await primeProgressPanelComponent(runtime);
    mocks.createVueShadowUi.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(current);
    const old = runtime.mountTranslationProgressPanel({isInvalid: false} as never)!;
    runtime.unmountTranslationProgressPanel();
    const fresh = runtime.mountTranslationProgressPanel()!;
    let settled = false;
    void fresh.then(value => {settled = (value as {panel?: string} | null)?.panel === 'current';});
    for (let turn = 0; turn < 10; turn++) await Promise.resolve();
    const prompt = settled;
    if (!prompt) {pending.reject(new Error('old mount failed'));await old;}
    expect(prompt).toBe(true);
    pending.reject(new Error('old mount failed'));await old;
    expect(runtime.mountTranslationProgressPanel()).toBeNull();
    runtime.unmountTranslationProgressPanel();expect(current.remove).toHaveBeenCalledOnce();finish();log.mockRestore();
  });

  it('bounds hung progress panel creations and retries the latest request when a slot opens', async () => {
    const first = pendingUi(), second = pendingUi();
    const staleFirst = ui(), staleSecond = ui(), live = ui({panel: 'latest'});
    const {runtime, finish} = await loadProgressPanelRuntime(true);
    await primeProgressPanelComponent(runtime);
    mocks.createVueShadowUi.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockResolvedValueOnce(live);
    const old = runtime.mountTranslationProgressPanel({isInvalid: false} as never)!;
    runtime.unmountTranslationProgressPanel();
    const previous = runtime.mountTranslationProgressPanel()!;
    runtime.unmountTranslationProgressPanel();
    expect(runtime.mountTranslationProgressPanel()).toBeNull();
    expect(mocks.createVueShadowUi).toHaveBeenCalledTimes(2);
    expect(mocks.showPageNotice).toHaveBeenCalledWith(expect.stringContaining('进度面板'), 'error', expect.objectContaining({key: 'translation-progress-mount-wait'}));
    first.resolve(staleFirst);await old;
    await vi.waitFor(() => expect(mocks.createVueShadowUi).toHaveBeenCalledTimes(3));
    await vi.waitFor(() => expect(runtime.mountTranslationProgressPanel()).toBeNull());
    second.resolve(staleSecond);await previous;
    expect(staleFirst.remove).toHaveBeenCalledOnce();expect(staleSecond.remove).toHaveBeenCalledOnce();
    expect(live.remove).not.toHaveBeenCalled();runtime.unmountTranslationProgressPanel();expect(live.remove).toHaveBeenCalledOnce();
    expect(mocks.dismissPageNotice).toHaveBeenCalledWith('translation-progress-mount-wait');
    finish();
  });

  it('coalesces repeated blocked mount requests and suppresses a hidden notice after disabling the panel', async () => {
    const first = pendingUi(), second = pendingUi();
    const {runtime, finish} = await loadProgressPanelRuntime(true);
    await primeProgressPanelComponent(runtime);
    mocks.createVueShadowUi.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    Object.defineProperty(document, 'visibilityState', {configurable: true, value: 'hidden'});
    runtime.mountTranslationProgressPanel({} as never);runtime.unmountTranslationProgressPanel();
    runtime.mountTranslationProgressPanel();runtime.unmountTranslationProgressPanel();
    mocks.showPageNotice.mockClear();
    expect(runtime.mountTranslationProgressPanel()).toBeNull();
    expect(runtime.mountTranslationProgressPanel()).toBeNull();
    expect(mocks.createVueShadowUi).toHaveBeenCalledTimes(2);
    mocks.config.translationProgressPanelEnabled = false;
    Object.defineProperty(document, 'visibilityState', {configurable: true, value: 'visible'});
    document.dispatchEvent(new Event('visibilitychange'));
    expect(mocks.showPageNotice).not.toHaveBeenCalled();
    runtime.unmountTranslationProgressPanel();
    first.resolve(ui());second.resolve(ui());await Promise.all([first.promise, second.promise]);
    finish();
  });

  it('defers the recovery notice until the page is visible and removes it on disable', async () => {
    const first = pendingUi(), second = pendingUi();
    const {runtime, finish} = await loadProgressPanelRuntime(true);
    await primeProgressPanelComponent(runtime);
    mocks.createVueShadowUi.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    Object.defineProperty(document, 'visibilityState', {configurable: true, value: 'hidden'});
    runtime.mountTranslationProgressPanel({} as never);runtime.unmountTranslationProgressPanel();
    runtime.mountTranslationProgressPanel();runtime.unmountTranslationProgressPanel();
    mocks.showPageNotice.mockClear();runtime.mountTranslationProgressPanel();
    expect(mocks.showPageNotice).not.toHaveBeenCalled();
    document.dispatchEvent(new Event('visibilitychange'));expect(mocks.showPageNotice).not.toHaveBeenCalled();
    Object.defineProperty(document, 'visibilityState', {configurable: true, value: 'visible'});
    document.dispatchEvent(new Event('visibilitychange'));
    expect(mocks.showPageNotice).toHaveBeenCalledOnce();
    runtime.unmountTranslationProgressPanel();expect(mocks.dismissPageNotice).toHaveBeenCalledWith('translation-progress-mount-wait');
    first.resolve(ui());second.resolve(ui());await Promise.all([first.promise, second.promise]);
    finish();
  });

  it.each(['show', 'listen', 'dismiss', 'remove'] as const)('keeps the panel lifecycle safe when notice %s fails', async failure => {
    const first = pendingUi(), second = pendingUi(), third = pendingUi();
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const {runtime, finish} = await loadProgressPanelRuntime(true);
    await primeProgressPanelComponent(runtime);
    mocks.createVueShadowUi.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise);
    runtime.mountTranslationProgressPanel({} as never);runtime.unmountTranslationProgressPanel();runtime.mountTranslationProgressPanel();runtime.unmountTranslationProgressPanel();
    if (failure === 'show') mocks.showPageNotice.mockImplementationOnce(() => {throw new Error('show');});
    if (failure === 'listen') {Object.defineProperty(document, 'visibilityState', {configurable:true,value:'hidden'});vi.spyOn(document,'addEventListener').mockImplementationOnce(() => {throw new Error('listen');});}
    if (failure === 'remove') {Object.defineProperty(document, 'visibilityState', {configurable:true,value:'hidden'});vi.spyOn(document,'removeEventListener').mockImplementationOnce(() => {throw new Error('remove');});}
    runtime.mountTranslationProgressPanel();
    if (failure === 'dismiss') mocks.dismissPageNotice.mockImplementationOnce(() => {throw new Error('dismiss');});
    if (failure === 'remove') {Object.defineProperty(document, 'visibilityState', {configurable:true,value:'visible'});document.dispatchEvent(new Event('visibilitychange'));}
    first.resolve(ui());await vi.waitFor(() => expect(mocks.createVueShadowUi).toHaveBeenCalledTimes(3));
    third.resolve(ui());await vi.waitFor(() => expect(mocks.dismissPageNotice).toHaveBeenCalledWith('translation-progress-mount-wait'));
    expect(log).toHaveBeenCalled();runtime.unmountTranslationProgressPanel();second.resolve(ui());await second.promise;finish();vi.restoreAllMocks();
  });

  it.each([false, true])('cleans a hidden recovery listener on disable, even if removal throws: %s', async throws => {
    const first = pendingUi(), second = pendingUi();
    const {runtime, finish} = await loadProgressPanelRuntime(true);
    await primeProgressPanelComponent(runtime);
    mocks.createVueShadowUi.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    Object.defineProperty(document, 'visibilityState', {configurable: true, value: 'hidden'});
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    runtime.mountTranslationProgressPanel({} as never);runtime.unmountTranslationProgressPanel();
    runtime.mountTranslationProgressPanel();runtime.unmountTranslationProgressPanel();runtime.mountTranslationProgressPanel();
    if (throws) vi.spyOn(document, 'removeEventListener').mockImplementationOnce(() => {throw new Error('remove');});
    runtime.unmountTranslationProgressPanel();
    Object.defineProperty(document, 'visibilityState', {configurable: true, value: 'visible'});
    document.dispatchEvent(new Event('visibilitychange'));expect(mocks.showPageNotice).not.toHaveBeenCalled();
    if (throws) expect(log).toHaveBeenCalled();
    first.resolve(ui());second.resolve(ui());await Promise.all([first.promise, second.promise]);finish();vi.restoreAllMocks();
  });

  it('does not let an older progress creation clear a newer pending mount', async () => {
    const first = pendingUi(), second = pendingUi();const stale = ui(), live = ui({panel: 'new'});
    const {runtime, finish} = await loadProgressPanelRuntime(true);
    await primeProgressPanelComponent(runtime);
    mocks.createVueShadowUi.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const old = runtime.mountTranslationProgressPanel({isInvalid: false} as never)!;
    runtime.unmountTranslationProgressPanel();const current = runtime.mountTranslationProgressPanel()!;
    first.resolve(stale);await old;
    expect(runtime.mountTranslationProgressPanel()).toBe(current);
    second.resolve(live);await expect(current).resolves.toEqual({panel: 'new'});
    expect(stale.remove).toHaveBeenCalledOnce();expect(live.remove).not.toHaveBeenCalled();
    runtime.unmountTranslationProgressPanel();
    finish();
  });

  it('preserves the new owner during synchronous unmount and remount from creation', async () => {
    const first = pendingUi(), second = pendingUi();const stale = ui(), live = ui({panel: 'new'});
    const {runtime, finish} = await loadProgressPanelRuntime(true);
    await primeProgressPanelComponent(runtime);
    let current: Promise<unknown> | null | undefined;
    mocks.createVueShadowUi.mockImplementationOnce(() => {
      runtime.unmountTranslationProgressPanel();current = runtime.mountTranslationProgressPanel();return first.promise;
    }).mockReturnValueOnce(second.promise);
    const old = runtime.mountTranslationProgressPanel({isInvalid: false} as never)!;
    expect(runtime.mountTranslationProgressPanel()).toBe(current);
    first.resolve(stale);await old;expect(runtime.mountTranslationProgressPanel()).toBe(current);
    second.resolve(live);await expect(current).resolves.toEqual({panel: 'new'});
    expect(stale.remove).toHaveBeenCalledOnce();runtime.unmountTranslationProgressPanel();
    finish();
  });

  it('releases the progress panel creation slot on synchronous creation failure', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const {runtime, finish} = await loadProgressPanelRuntime(true);
    await primeProgressPanelComponent(runtime);
    mocks.createVueShadowUi.mockImplementationOnce(() => {throw new Error('synchronous failure');}).mockResolvedValueOnce(ui({panel: 'retry'}));
    expect(await runtime.mountTranslationProgressPanel({isInvalid: false} as never)).toBeNull();
    await expect(runtime.mountTranslationProgressPanel()).resolves.toEqual({panel: 'retry'});
    expect(error).toHaveBeenCalled();runtime.unmountTranslationProgressPanel();finish();error.mockRestore();
  });

  it('面板没有 exposed instance 时仍保持单例', async () => {
    const mountedUi = {remove: vi.fn()};
    mocks.createVueShadowUi.mockResolvedValue(mountedUi);
    const {runtime, finish} = await loadProgressPanelRuntime(true);

    await expect(runtime.mountTranslationProgressPanel({} as never)).resolves.toBeNull();
    expect(runtime.mountTranslationProgressPanel()).toBeNull();
    expect(mocks.createVueShadowUi).toHaveBeenCalledOnce();
    runtime.unmountTranslationProgressPanel();
    expect(mountedUi.remove).toHaveBeenCalledOnce();
    finish();
  });

  it('阴影宿主从页面脱离后重新挂载，不滞留在失效单例', async () => {
    const detachedHost = {isConnected: false};
    const detachedUi = {remove: vi.fn(), shadowHost: detachedHost, mounted: {}};
    const liveUi = {remove: vi.fn(), shadowHost: {isConnected: true}, mounted: {}};
    mocks.createVueShadowUi.mockResolvedValueOnce(detachedUi).mockResolvedValueOnce(liveUi);
    const {runtime, finish} = await loadProgressPanelRuntime(true);

    await runtime.mountTranslationProgressPanel({isInvalid: false} as never);
    await runtime.mountTranslationProgressPanel();
    expect(detachedUi.remove).toHaveBeenCalledOnce();
    expect(mocks.createVueShadowUi).toHaveBeenCalledTimes(2);
    runtime.unmountTranslationProgressPanel();
    expect(liveUi.remove).toHaveBeenCalledOnce();
    finish();
  });

  it('仅失败模式下挂载进行中若失败已恢复清零，则丢弃迟到 Shadow UI 且不再显示面板', async () => {
    const pending = pendingUi();
    const staleUi = ui({panel: 'stale-failure'});
    const {runtime, progress} = await loadProgressPanelRuntime(false);
    mocks.config.translationProgressPanelEnabled = true;
    const warmupSession = progress.startFullPageTranslationProgress();
    await primeProgressPanelComponent(runtime);
    progress.finishFullPageTranslationProgress(warmupSession);

    mocks.config.translationProgressPanelEnabled = false;
    mocks.createVueShadowUi.mockReturnValueOnce(pending.promise);
    const sessionId = progress.startFullPageTranslationProgress();
    progress.updateFullPageTranslationProgress(sessionId, {running: 0, queued: 0, offscreen: 0, failed: 2, retryable: 2});
    const request = runtime.mountTranslationProgressPanel({isInvalid: false} as never)!;
    // 挂载进行中时视为已挂载，避免并发重复触发
    expect(runtime.isTranslationProgressPanelMounted()).toBe(true);
    // 重试在挂载完成前全部成功（failed -> 0）
    progress.updateFullPageTranslationProgress(sessionId, {running: 0, queued: 0, offscreen: 0, completed: 2, failed: 0, retryable: 0});
    pending.resolve(staleUi);

    await expect(request).resolves.toBeNull();
    expect(staleUi.remove).toHaveBeenCalledOnce();
    // 后续新会话进行中若用户实时开启进度面板，isTranslationProgressPanelMounted 返回 false 以便注册表立即补挂 Shadow UI
    progress.finishFullPageTranslationProgress(sessionId);
    const healthySession = progress.startFullPageTranslationProgress();
    progress.updateFullPageTranslationProgress(healthySession, {running: 1, queued: 0, offscreen: 0});
    expect(runtime.isTranslationProgressPanelMounted()).toBe(true);
    mocks.config.translationProgressPanelEnabled = true;
    expect(runtime.isTranslationProgressPanelMounted()).toBe(false);
    const liveUi = ui({panel: 'live-after-toggle'});
    mocks.createVueShadowUi.mockResolvedValueOnce(liveUi);
    await expect(runtime.mountTranslationProgressPanel()).resolves.toEqual({panel: 'live-after-toggle'});
    expect(runtime.isTranslationProgressPanelMounted()).toBe(true);
    runtime.unmountTranslationProgressPanel();
    expect(liveUi.remove).toHaveBeenCalledOnce();
    progress.finishFullPageTranslationProgress(healthySession);
  });
});

 it('漫画入口订阅当前状态、只接收可信点击，卸载清理订阅', async () => {
    mocks.createVueShadowUi.mockResolvedValue(ui());
    const runtime = await import('@/src/features/floating-ball/content/runtime');
    await runtime.mountFloatingBall({} as never);
    const props = mocks.createVueShadowUi.mock.calls[0][1].props;
    mocks.subscribeMangaTranslation.mock.calls[0][0]({available: true, active: true, pending: true, errors: 0});
    expect(props.manga).toEqual({available: true, active: true, pending: true, errors: 0});
    props.onMangaToggle({isTrusted: false}); expect(mocks.openMangaEntry).not.toHaveBeenCalled();
    props.onMangaToggle({isTrusted: true}); expect(mocks.openMangaEntry).toHaveBeenCalledOnce();
    props.onMangaReading({isTrusted:false});expect(mocks.openMangaReading).not.toHaveBeenCalled();
    const event={isTrusted:true};props.onMangaReading(event);expect(mocks.openMangaReading).toHaveBeenCalledWith(event);
    mocks.subscribeMangaReading.mock.calls[0][0](true);expect(props.mangaReadingState.open).toBe(true);
    runtime.unmountFloatingBall(); expect(mocks.unsubscribeMangaTranslation).toHaveBeenCalledOnce();expect(mocks.unsubscribeMangaReading).toHaveBeenCalledOnce();
 });

 it('智能高亮快捷入口订阅状态、仅响应可信点击，并在同步失败/过期/卸载时释放订阅', async () => {
    mocks.createVueShadowUi.mockResolvedValueOnce(ui());
    const runtime = await import('@/src/features/floating-ball/content/runtime');
    const unsubscribe = vi.fn();
    let emitActive: ((active: boolean) => void) | undefined;
    const toggle = vi.fn();
    const highlightPort = {
      isSupported: () => true,
      isActive: () => false,
      subscribe: vi.fn((cb: (active: boolean) => void) => { emitActive = cb; return unsubscribe; }),
      toggle,
    };
    await runtime.mountFloatingBall({} as never, highlightPort);
    const props = mocks.createVueShadowUi.mock.calls[0][1].props;
    expect(props.highlight).toEqual({available: true, active: false});
    emitActive?.(true);
    expect(props.highlight.active).toBe(true);
    props.onHighlightToggle({isTrusted: false}); expect(toggle).not.toHaveBeenCalled();
    const trusted = {isTrusted: true} as MouseEvent;
    props.onHighlightToggle(trusted); expect(toggle).toHaveBeenCalledWith(trusted);
    runtime.unmountFloatingBall();
    expect(unsubscribe).toHaveBeenCalledOnce();

    // 同步创建抛错时同样释放智能高亮订阅
    const unsubscribeFail = vi.fn();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.createVueShadowUi.mockImplementationOnce(() => { throw new Error('sync mount fail'); });
    try {
      await runtime.mountFloatingBall({} as never, {...highlightPort, subscribe: () => unsubscribeFail});
      expect(unsubscribeFail).toHaveBeenCalledOnce();
    } finally {
      consoleError.mockRestore();
      runtime.unmountFloatingBall();
    }
 });

 it('悬浮球分块动态导入失败时重置缓存并吞掉预热拒绝，后续挂载可重试', async () => {
    vi.resetModules();
    let failOnce = true;
    vi.doMock('@/src/features/floating-ball/ui/FloatingBall.vue', () => {
      if (failOnce) {
        failOnce = false;
        throw new Error('lazy chunk load failed');
      }
      return {default: {name: 'FloatingBall'}};
    });
    try {
      mocks.createVueShadowUi.mockResolvedValueOnce(ui()).mockResolvedValueOnce(ui());
      const runtime = await import('@/src/features/floating-ball/content/runtime');
      await runtime.mountFloatingBall({} as never);
      await Promise.resolve();
      await Promise.resolve();
      runtime.unmountFloatingBall();

      await runtime.mountFloatingBall({} as never);
      expect(failOnce).toBe(false);
      runtime.unmountFloatingBall();
    } finally {
      vi.doMock('@/src/features/floating-ball/ui/FloatingBall.vue', () => ({default: {name: 'FloatingBall'}}));
      vi.resetModules();
    }
 });
