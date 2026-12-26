/**
 * @file src/app/popup/mount.ts
 * 文件职责：在零 Service Worker 唤醒的视图模型就绪后，组装并挂载 Popup Vue 应用。
 * 主要内容：将 i18n 与主题运行期端口绑定至轻量 `popupVmClient`（避免静态导入 `store.ts` 与 `interfaceFonts.ts`）；等待 `PopupViewModelV1` 水合并复验最新引导、语言与皮肤后创建根组件；界面字体改在首绘后经 `requestAnimationFrame` 动态按需加载 `interfaceFonts.ts` 并保留 SHA-256 校验；保留 Firefox Android、Safari 触摸与独立标签页布局标记及往返缓存生命周期语义。
 * 模块边界：不静态导入 `services/config/store`、`services/interfaceFonts`、`cs-config-runtime` 或 `cs-shared-core`；不读取网页正文、不保存配置；业务交互由 PopupApp 和 feature 公共入口完成。
 */
import {createApp, type Component} from 'vue';
import browser from 'webextension-polyfill';
import {browserCapabilities} from '@/src/platform/browser/capabilities';
import {DEFAULT_UI_LANGUAGE, type UiLanguage} from '@/src/core/i18n/language';
import type {Config} from '@/src/core/config/model';
import type {InterfaceFont} from '@/src/core/config/interfaceAppearance';
import {configureUiI18nRuntimePorts, createUiI18nPlugin} from '@/src/ui/i18n';
import {configureThemeConfigSource} from '@/src/ui/useThemeMode';
import {
  applyInterfaceReducedMotion,
  applyInterfaceSkin,
  applyInterfaceTheme,
  configureInterfaceFontRuntime,
  persistPopupStartupAppearance,
  prepareInterfaceFont,
  resolveRuntimeInterfaceSkin,
} from '@/src/ui/interfaceAppearance';
import {ensureInterfaceSkinStyles} from '@/src/ui/interfaceSkinStyles';
import {
  ensurePopupVmReady,
  getPopupVm,
  getPopupVmHydrationStatus,
  requestPopupPatch,
  subscribePopupVm,
} from './popupVmClient';

let popupUiPortsRegistered = false;

function ensurePopupUiPortsRegistered(): void {
  if (popupUiPortsRegistered) return;
  popupUiPortsRegistered = true;
  const safeReady = Promise.resolve().then(() => ensurePopupVmReady()).then(() => undefined, () => undefined);
  configureUiI18nRuntimePorts({
    getUiLanguage: () => getPopupVm().uiLanguage,
    configReady: safeReady,
    getConfigRevision: () => getPopupVm().configRev,
    subscribeConfig: subscribePopupVm,
    requestConfigPatch: (patch, sendMessage) => requestPopupPatch(patch, sendMessage),
    ensureUiLanguageBundle: async (language) => {
      if (language === DEFAULT_UI_LANGUAGE) return true;
      const {ensurePopupUiLanguageBundle} = await import('@/src/platform/i18n/uiLanguageBundles');
      return ensurePopupUiLanguageBundle(language);
    },
  });
  configureThemeConfigSource({
    getConfig: () => getPopupVm() as unknown as Config,
    subscribe: (listener) => subscribePopupVm((next) => listener(next as unknown as Config)),
  });
}

async function prepareLanguageBundleIfNeeded(language: UiLanguage): Promise<void> {
  if (language === DEFAULT_UI_LANGUAGE) return;
  const {preparePopupUiLanguageBundleForBoot} = await import('@/src/platform/i18n/uiLanguageBundles');
  await preparePopupUiLanguageBundleForBoot(language);
}

/** Popup 的唯一组装入口：视图模型就绪后才创建界面，首绘后再按需加载自定义界面字体。 */
export async function mountPreparedPopupApp(selector: string): Promise<void> {
  ensurePopupUiPortsRegistered();
  const target = typeof window === 'undefined' ? undefined : window;
  const root = document.documentElement;
  let exited = false;
  let mounted = false;
  let disposed = false;
  let persistedHidden = false;
  let androidPlatform = false;
  let tabHosted = false;
  let ownsAndroidWidth = false;
  let ownsSafariTouchWidth = false;
  let ownsTabWidth = false;
  let fontFrameId: number | undefined;
  let fontTimerId: ReturnType<typeof setTimeout> | undefined;
  let unsubscribeFont: (() => void) | undefined;
  let lastScheduledFont: InterfaceFont = 'system';

  const cancelScheduledFont = () => {
    if (fontFrameId !== undefined && typeof target?.cancelAnimationFrame === 'function') {
      target.cancelAnimationFrame(fontFrameId);
    }
    fontFrameId = undefined;
    if (fontTimerId !== undefined) {
      clearTimeout(fontTimerId);
      fontTimerId = undefined;
    }
  };

  const schedulePostPaintInterfaceFont = (font: InterfaceFont) => {
    if (disposed || font === 'system' || font === lastScheduledFont) return;
    lastScheduledFont = font;
    cancelScheduledFont();
    const run = () => {
      fontFrameId = undefined;
      fontTimerId = undefined;
      void import('@/src/services/interfaceFonts')
        .then(({createInterfaceFontLoader, getCachedInterfaceFonts}) => {
          if (disposed) return;
          configureInterfaceFontRuntime({
            createLoader: createInterfaceFontLoader,
            getCachedFonts: getCachedInterfaceFonts,
          });
          return prepareInterfaceFont(font);
        })
        .catch(() => {});
    };
    if (typeof target?.requestAnimationFrame === 'function') {
      fontFrameId = target.requestAnimationFrame(run);
    } else {
      fontTimerId = setTimeout(run, 0);
    }
  };

  const releaseLayoutMarkers = () => {
    if (ownsAndroidWidth && root.getAttribute('data-fluentread-android-popup') === '') root.removeAttribute('data-fluentread-android-popup');
    ownsAndroidWidth = false;
    if (ownsSafariTouchWidth && root.getAttribute('data-fluentread-safari-touch-popup') === '') root.removeAttribute('data-fluentread-safari-touch-popup');
    ownsSafariTouchWidth = false;
    if (ownsTabWidth && root.getAttribute('data-fluentread-tab-popup') === '') root.removeAttribute('data-fluentread-tab-popup');
    ownsTabWidth = false;
  };
  const releaseContainer = () => {
    exited = true;
    disposed = true;
    cancelScheduledFont();
    unsubscribeFont?.();
    unsubscribeFont = undefined;
    target?.removeEventListener('pagehide', onPageHide);
    target?.removeEventListener('pageshow', onPageShow);
    releaseLayoutMarkers();
  };
  const onPageHide = (event: PageTransitionEvent) => {
    if (event.persisted && mounted && !disposed) {
      persistedHidden = true;
      releaseLayoutMarkers();
    } else releaseContainer();
  };
  const onPageShow = (event: PageTransitionEvent) => {
    if (!event.persisted || !persistedHidden || disposed || !mounted) return;
    persistedHidden = false;
    applyLayoutMarkers();
  };
  target?.addEventListener('pagehide', onPageHide);
  target?.addEventListener('pageshow', onPageShow);
  function applyLayoutMarkers() {
    if (disposed || persistedHidden) return;
    // Safari 恢复时重验当前输入能力；仍由其它宿主持有的标记不覆盖。
    if (browserCapabilities.browser === 'safari') {
      try {
        if (target?.matchMedia('(any-pointer: coarse)').matches && !disposed && !persistedHidden
          && !root.hasAttribute('data-fluentread-safari-touch-popup')) {
          root.setAttribute('data-fluentread-safari-touch-popup', '');
          ownsSafariTouchWidth = true;
        }
      } catch {
        // 输入能力不可用时保留固有宽度，不阻断配置或界面组装。
      }
    }
    if (androidPlatform && !disposed && !persistedHidden && !root.hasAttribute('data-fluentread-android-popup')) {
      root.setAttribute('data-fluentread-android-popup', '');
      ownsAndroidWidth = true;
    }
    if (tabHosted && !root.hasAttribute('data-fluentread-tab-popup')) {
      root.setAttribute('data-fluentread-tab-popup', '');
      ownsTabWidth = true;
    }
  }
  applyLayoutMarkers();
  // Safari 工具栏也可能关联当前网页的标签 ID。只有本窗口属于 tab 类型才使用视口约束。
  void (async () => {
    try {
      if (browserCapabilities.browser === 'safari') {
        tabHosted = Boolean(target && browser.extension.getViews({type: 'tab'}).includes(target));
      } else {
        const tab = await browser.tabs.getCurrent();
        if (disposed) return;
        const id = tab?.id;
        tabHosted = typeof id === 'number' && Number.isSafeInteger(id) && id >= 0;
      }
      if (tabHosted) applyLayoutMarkers();
    } catch {
      // API 不可用时沿用工具栏固有尺寸；不阻断配置、语言引导或菜单挂载。
    }
  })();
  // Android 容器已有固定视口；桌面固有尺寸不能依赖 viewport 的首次协商结果。
  if (browserCapabilities.browser === 'firefox') {
    void (async () => {
      try {
        const platform = await browser.runtime.getPlatformInfo();
        if (disposed) return;
        androidPlatform = platform.os === 'android';
        applyLayoutMarkers();
      } catch {
        // 平台 API 不可用时保留固有尺寸，不阻断配置、语言引导或翻译菜单。
      }
    })();
  }
  try {
    await ensurePopupVmReady();
    if (exited) return;
    if (getPopupVmHydrationStatus() !== 'ready') throw new Error('Popup configuration is not ready');
    const applyPreMountAppearance = () => {
      const vm = getPopupVm();
      const resolvedSkin = resolveRuntimeInterfaceSkin(vm.interfaceSkin, vm.interfaceSkinMode);
      applyInterfaceSkin(resolvedSkin);
      applyInterfaceReducedMotion(vm.animations === false);
      if (vm.theme === 'dark' || vm.theme === 'light') {
        applyInterfaceTheme(vm.theme === 'dark');
      } else if (root.dataset.fluentreadStartupTheme === '1') {
        try {
          root.classList.toggle('dark', Boolean(target?.matchMedia?.('(prefers-color-scheme: dark)')?.matches));
        } catch {
          root.classList.remove('dark');
        }
      }
      delete root.dataset.fluentreadStartupTheme;
      root.style.removeProperty('--popup-startup-bg');
      persistPopupStartupAppearance(resolvedSkin, vm.theme, vm.interfaceSkinMode);
      return resolvedSkin;
    };
    let activeSkin = applyPreMountAppearance();
    let preparedLanguage: UiLanguage | undefined;
    let preparedSkin: typeof activeSkin | undefined;
    let onboarding: boolean;
    let App: Component;
    do {
      const vm = getPopupVm();
      onboarding = !vm.uiLanguageSetupCompleted;
      const language = vm.uiLanguage;
      const skin = activeSkin;
      const [rootModule] = await Promise.all([
        onboarding ? import('./PopupOnboarding.vue') : import('./PopupApp.vue'),
        onboarding || language === preparedLanguage ? undefined : prepareLanguageBundleIfNeeded(language),
        skin === preparedSkin ? undefined : ensureInterfaceSkinStyles(skin),
      ]);
      if (exited) return;
      if (getPopupVmHydrationStatus() !== 'ready') throw new Error('Popup configuration is not ready');
      App = rootModule.default;
      if (!onboarding) preparedLanguage = language;
      preparedSkin = skin;
      const latestVm = getPopupVm();
      activeSkin = resolveRuntimeInterfaceSkin(latestVm.interfaceSkin, latestVm.interfaceSkinMode);
      // 模块由浏览器缓存；只补齐加载期间变化的配置，避免首帧先使用旧资源。
    } while (onboarding !== !getPopupVm().uiLanguageSetupCompleted
      || (!onboarding && preparedLanguage !== getPopupVm().uiLanguage)
      || preparedSkin !== activeSkin);
    applyPreMountAppearance();
    const app = createApp(App);
    app.use(createUiI18nPlugin({documentRoot: document.body, uiRoot: null, documentTitleKey: 'metadata.popupTitle'}));
    app.onUnmount(releaseContainer);
    // 由唯一的 WXT 启动入口提供挂载目标，避免 app 层假定页面结构。
    app.mount(selector);
    mounted = true;
    schedulePostPaintInterfaceFont(getPopupVm().interfaceFont);
    unsubscribeFont = subscribePopupVm((next) => {
      schedulePostPaintInterfaceFont(next.interfaceFont);
    });
  } finally {
    if (!mounted) releaseContainer();
  }
}
