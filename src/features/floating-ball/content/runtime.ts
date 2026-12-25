/**
 * @file src/features/floating-ball/content/runtime.ts
 * 文件职责：协调悬浮球组件在网页中的创建、恢复位置、显隐、全屏避让、高级外观同步、权威翻译状态同步和卸载，并向组件注入全文翻译、漫画连续翻译切换与打开扩展快捷面板的动作。
 * 主要内容：维护单例 Shadow UI 与迟到挂载 requestId；本次隐藏只作用于当前文档，网站和全局隐藏复用现有配置；拖动坐标作为同一补丁保存，卸载释放订阅但不恢复全文会话。
 * 模块边界：运行时只拥有挂载和桥接职责，不实现拖拽视觉、外观归一化或全文翻译算法；FloatingBall.vue 负责交互，core/config 负责字段归一化，full-page feature 提供翻译动作，配置持久化通过 services/config 完成。
 * 限流挂载：超出并发创建上限时返回等待重试结果的 Promise，不再以 null 让 registry 误报失败。
 */
import type {
  FloatingBallDisplayModeState,
  FloatingBallHideScope,
  FloatingBallHighlightPort,
  FloatingBallHighlightStatus,
  FloatingBallPresentation,
} from '@/src/features/floating-ball/types';
import {config, requestConfigPatch, subscribeConfig} from '@/src/services/config/store';
import {commandPaletteHotkeyDisplayName} from '@/src/core/config/commandPalette';
import {styles} from '@/src/core/config/constants';
import type {Config} from '@/src/core/config/model';
import {getSiteBaseDomain, isFloatingBallDisabledOnSite, resolveSiteTranslationDisplay} from '@/src/core/site-rules/domain';
import {defineAsyncComponent, defineComponent, h, reactive, shallowRef} from 'vue';
import {subscribeMangaTranslation, openMangaEntry, openMangaReading, subscribeMangaReading, type MangaTranslationStatus} from '@/src/features/image-translation/bridge/public';
import {isCommandPaletteMounted, openCommandPalette} from '@/src/features/command-palette/public';
import browser from 'webextension-polyfill';
import {
  autoTranslateEnglishPage,
  getTranslationToolbarStatus,
  isFullPageTranslationActive,
  restoreOriginalContent,
  subscribeFullPageTranslationProgress,
  subscribeTranslationToolbarStatus,
  type TranslationToolbarStatus,
} from '@/src/features/full-page-translation/public';
import type { ContentScriptContext } from 'wxt/utils/content-script-context';
import type { ShadowRootContentScriptUi } from 'wxt/utils/content-script-ui/shadow-root';
import {createVueShadowUi, type VueShadowMount} from '@/src/platform/shadow-ui';
import {getFullscreenElement, onFullscreenChange} from '@/src/platform/dom/fullscreen';
import {createAnchoredPopup} from './anchoredPopup';
import {normalizeUiLanguage, translate} from '@/src/core/i18n';
import {dismissPageNotice, showPageNotice} from '@/src/features/page-notice/public';

interface FloatingBallExposed {
  setTranslationState: (isTranslating: boolean) => void;
  setTranslationStatus: (status: TranslationToolbarStatus) => void;
  setPosition: (side: 'left' | 'right', verticalPosition: number | null) => void;
  setPopupOpen?: (open: boolean) => void;
}

let floatingBallLoader: Promise<{default: typeof import('@/src/features/floating-ball/ui/FloatingBall.vue').default}> | null = null;

function loadFloatingBallModule() {
  return floatingBallLoader ??= import('@/src/features/floating-ball/ui/FloatingBall.vue')
    .catch((error) => {
      floatingBallLoader = null;
      throw error;
    });
}

const AsyncFloatingBall = defineAsyncComponent(() => loadFloatingBallModule().then((mod) => mod.default));
export const FloatingBallLazyHost = defineComponent({
  name: 'FloatingBallLazyHost',
  inheritAttrs: false,
  setup(_, {attrs, expose}) {
    const inner = shallowRef<FloatingBallExposed | null>(null);
    let pendingState: boolean | undefined;
    let pendingStatus: TranslationToolbarStatus | undefined;
    let pendingPosition: readonly ['left' | 'right', number | null] | undefined;
    let pendingPopupOpen: boolean | undefined;
    const attachInner = (instance: unknown) => {
      const next = instance as FloatingBallExposed | null;
      inner.value = next;
      if (!next) return;
      if (pendingState !== undefined) { next.setTranslationState(pendingState); pendingState = undefined; }
      if (pendingStatus !== undefined) { next.setTranslationStatus(pendingStatus); pendingStatus = undefined; }
      if (pendingPosition !== undefined) { next.setPosition(pendingPosition[0], pendingPosition[1]); pendingPosition = undefined; }
      if (pendingPopupOpen !== undefined) { next.setPopupOpen?.(pendingPopupOpen); pendingPopupOpen = undefined; }
    };
    expose({
      setTranslationState: (v: boolean) => { if (inner.value) inner.value.setTranslationState(v); else pendingState = v; },
      setTranslationStatus: (s: TranslationToolbarStatus) => { if (inner.value) inner.value.setTranslationStatus(s); else pendingStatus = s; },
      setPosition: (side: 'left' | 'right', y: number | null) => { if (inner.value) inner.value.setPosition(side, y); else pendingPosition = [side, y]; },
      setPopupOpen: (open: boolean) => { if (inner.value) inner.value.setPopupOpen?.(open); else pendingPopupOpen = open; },
    });
    return () => h(AsyncFloatingBall, {...attrs, ref: attachInner});
  },
});

let floatingBallInstance: FloatingBallExposed | null = null;
let floatingBallUi: ShadowRootContentScriptUi<VueShadowMount> | null = null;
let hiddenForDocument = false;
const hiddenForPageListeners = new Set<(hidden: boolean) => void>();
let mountingPromise: Promise<FloatingBallExposed | null> | null = null;
let mountRequestId = 0;
let unfinishedMounts = 0;
/** 被限流的挂载等待下一次重试结果，避免 registry 把有意延后的挂载误报为失败。 */
let deferredMount: {promise: Promise<FloatingBallExposed | null>; resolve(value: Promise<FloatingBallExposed | null> | null): void} | null = null;
let retryMountWhenAvailable = false;
let contentScriptContext: ContentScriptContext | null = null;
let unsubscribeFullPageTranslationProgress: (() => void) | null = null;
let unsubscribeTranslationToolbarStatus: (() => void) | null = null;
let unsubscribePresentationConfig: (() => void) | null = null;
let floatingBallPresentation: FloatingBallPresentation | null = null;
let removeFullscreenListener: (() => void) | null = null;
let unsubscribeMangaTranslation: (() => void) | null = null;
let unsubscribeMangaReading: (() => void) | null = null;
let floatingBallHighlightPort: FloatingBallHighlightPort | null = null;
let unsubscribeInformationHighlight: (() => void) | null = null;
let anchoredPopup: ReturnType<typeof createAnchoredPopup> | null = null;
let lastPopupAnchor: HTMLElement | null = null;
let userscriptPopupOpen = false;
const MOUNT_WAIT_NOTICE = 'floating-ball-mount-wait';
let removeMountWaitVisibility: (() => void) | null = null;

function detachMountWaitVisibility(): void {
    const removeVisibility = removeMountWaitVisibility;
    removeMountWaitVisibility = null;
    try {removeVisibility?.();} catch (error) {console.error('[FluentRead] 悬浮球恢复提示清理失败', error);}
}

function clearMountWaitNotice(): void {
    detachMountWaitVisibility();
    try {dismissPageNotice(MOUNT_WAIT_NOTICE);} catch (error) {console.error('[FluentRead] 悬浮球恢复提示清理失败', error);}
}

/** 隐藏页面的计时提示可能在用户切回前消失，首次可见时再提供恢复路径。 */
function announceMountWait(): void {
    detachMountWaitVisibility();
    const show = () => {
      try {showPageNotice(translate('floatingBall.mountPending', normalizeUiLanguage(config.uiLanguage)), 'error', {key: MOUNT_WAIT_NOTICE, durationMs: 10_000});}
      catch (error) {console.error('[FluentRead] 悬浮球恢复提示失败', error);}
    };
    if (document.visibilityState !== 'hidden') {show(); return;}
    let active = true;
    const reveal = () => {
      if (!active || document.visibilityState === 'hidden') return;
      detachMountWaitVisibility();
      if (config.on !== false && !config.disableFloatingBall && !floatingBallUi && isFloatingBallAllowedOnPage()) show();
    };
    document.addEventListener('visibilitychange', reveal);
    removeMountWaitVisibility = () => {active = false; document.removeEventListener('visibilitychange', reveal);};
}

function finishMountAttempt(): void {
    unfinishedMounts -= 1;
    const waiting = deferredMount;
    deferredMount = null;
    let retry: Promise<FloatingBallExposed | null> | null | undefined = null;
    if (retryMountWhenAvailable && unfinishedMounts < 2 && config.on !== false) {
      retryMountWhenAvailable = false;
      retry = mountFloatingBall();
    }
    waiting?.resolve(retry ?? null);
}

/** 把实时配置折叠为组件需要的展示契约；字段语义与归一化都由 core/config 保证。 */
function readPresentation(source: Config): FloatingBallPresentation {
    return {
        theme: source.theme,
        toolsDisplay: source.floatingBallToolsDisplay,
        hoverDelay: source.floatingBallHoverDelay,
        clickAction: source.floatingBallClickAction,
        compact: source.floatingBallCompact === true,
        settingsEntryVisible: source.floatingBallSettingsEntryVisible !== false,
        collapsedOpacity: source.floatingBallCollapsedOpacity,
        defaultMargin: source.floatingBallDefaultMargin,
        popoutMargin: source.floatingBallPopoutMargin,
    };
}

/** 计算当前页面实际生效的双语/仅译文状态与站点级仅译文约束。 */
function readDisplayModeState(source: Config, href: string = currentPageHref()): FloatingBallDisplayModeState {
    const locked = Boolean(source.translationOnlyDomains?.length)
        && resolveSiteTranslationDisplay({display: styles.bilingualTranslation, translationOnlyDomains: source.translationOnlyDomains}, href) === styles.singleTranslation;
    const effective = locked ? styles.singleTranslation : source.display;
    return {
        mode: effective === styles.bilingualTranslation ? 'bilingual' : 'single',
        locked,
    };
}

function isCommandPaletteEntryAvailable(source: Config): boolean {
    return import.meta.env.BROWSER !== 'userscript'
        && source.on !== false
        && source.commandPaletteEnabled !== false;
}

function getCommandPaletteShortcutLabel(source: Config): string {
    return commandPaletteHotkeyDisplayName(source.commandPaletteHotkey, source.customCommandPaletteHotkey);
}

async function toggleDisplayMode(event: MouseEvent): Promise<void> {
    if (!event?.isTrusted) return;
    const current = readDisplayModeState(config);
    if (current.locked) return;
    closePopup();
    const nextDisplay = current.mode === 'bilingual' ? styles.singleTranslation : styles.bilingualTranslation;
    try {
        await requestConfigPatch({display: nextDisplay}, browser.runtime.sendMessage.bind(browser.runtime));
    } catch (error) {
        console.error('[FluentRead] 切换译文显示模式失败', error);
        if (!contentScriptContext?.isInvalid) {
            showPageNotice(translate('readingUx.floatingBall.displayModeSaveFailed', normalizeUiLanguage(config.uiLanguage)), 'error');
        }
    }
}

function openCommandPaletteFromBall(event: MouseEvent): void {
    if (!event?.isTrusted || !isCommandPaletteEntryAvailable(config) || !isCommandPaletteMounted()) return;
    closePopup();
    void Promise.resolve(openCommandPalette()).catch((error: unknown) => {
        console.error('[FluentRead] 打开命令面板失败', error);
    });
}

/** 当前页面地址；内容脚本之外（测试、后台导入）没有 location 时按“无站点”处理。 */
function currentPageHref(): string {
    return typeof location === 'undefined' ? '' : location.href;
}

/** 当前文档的临时隐藏与网站规则只影响悬浮球，其他翻译入口仍然可用。 */
export function isFloatingBallAllowedOnPage(href: string = currentPageHref()): boolean {
    return !hiddenForDocument && !isFloatingBallDisabledOnSite(href, config.floatingBallDisabledDomains);
}

/** 查询悬浮球是否仅在当前文档会话中被临时隐藏。 */
export function isFloatingBallHiddenForPage(): boolean {
    return hiddenForDocument;
}

/** 订阅当前文档临时隐藏悬浮球的状态变更，便于油猴菜单及时刷新恢复入口。 */
export function subscribeFloatingBallHiddenForPage(listener: (hidden: boolean) => void): () => void {
    hiddenForPageListeners.add(listener);
    return () => { hiddenForPageListeners.delete(listener); };
}

function notifyFloatingBallHiddenForPage(hidden: boolean): void {
    for (const listener of [...hiddenForPageListeners]) {
        try { listener(hidden); } catch (error) { console.error('[FluentRead] 悬浮球隐藏状态通知失败', error); }
    }
}

/** 取消当前文档的临时隐藏状态并在满足条件时重新挂载悬浮球。 */
export function restoreFloatingBallForPage(): void {
    if (!hiddenForDocument) return;
    hiddenForDocument = false;
    notifyFloatingBallHiddenForPage(false);
    if (config.on !== false && !config.disableFloatingBall && isFloatingBallAllowedOnPage()) {
        void mountFloatingBall();
    }
}

/** 同步油猴快捷面板打开态，供悬浮球反映展开状态并在拖动或隐藏时收起面板。 */
export function setFloatingBallPopupOpen(open: boolean): void {
    userscriptPopupOpen = open;
    floatingBallInstance?.setPopupOpen?.(open);
}

/** 返回最近触发或当前悬浮球主按钮元素，供油猴快捷面板定位与关闭后归还焦点。 */
export function getFloatingBallAnchorElement(): HTMLElement | null {
    if (lastPopupAnchor?.isConnected) return lastPopupAnchor;
    return floatingBallUi?.uiContainer.querySelector<HTMLElement>('.floating-ball-main') ?? null;
}

function closePopup(): void {
    anchoredPopup?.close();
    if (userscriptPopupOpen) {
        userscriptPopupOpen = false;
        floatingBallInstance?.setPopupOpen?.(false);
        void browser.runtime.sendMessage({type: 'userscriptCloseQuickPanel'}).catch(() => undefined);
    }
}

async function hideFloatingBall(scope: FloatingBallHideScope, event: MouseEvent): Promise<void> {
    if (!event.isTrusted) return;
    if (scope === 'page') {
        hiddenForDocument = true;
        unmountFloatingBall();
        notifyFloatingBallHiddenForPage(true);
        if (import.meta.env.BROWSER === 'userscript' && !contentScriptContext?.isInvalid) {
            try {
                showPageNotice(translate('userscript.floatingBallHiddenNotice', normalizeUiLanguage(config.uiLanguage)), 'success', {key: 'userscript-floating-ball-hidden'});
            } catch { /* 页面通知不可用时仍保留已隐藏状态。 */ }
        }
        return;
    }

    const domain = scope === 'site' ? getSiteBaseDomain(currentPageHref()) : null;
    if (scope === 'site' && !domain) return;
    const patch = domain ? {floatingBallDisabledDomains: [...config.floatingBallDisabledDomains, domain]}
        : {disableFloatingBall: true};
    try {
        await requestConfigPatch(patch, browser.runtime.sendMessage.bind(browser.runtime));
    } catch (error) {
        console.error('[FluentRead] 保存悬浮球隐藏设置失败', error);
        if (!contentScriptContext?.isInvalid) {
            showPageNotice(translate('floatingBall.hide.saveFailed', normalizeUiLanguage(config.uiLanguage)), 'error');
        }
    }
}

function openPopup(event: MouseEvent): void {
    if (!event?.isTrusted || !floatingBallUi) return;
    const anchor = event.currentTarget instanceof HTMLElement ? event.currentTarget
        : floatingBallUi.uiContainer.querySelector<HTMLElement>('.floating-ball-main');
    if (!anchor) return;
    if (import.meta.env.BROWSER === 'userscript') {
        lastPopupAnchor = anchor;
        void browser.runtime.sendMessage({type: 'userscriptOpenQuickPanel'}).catch((error: unknown) => {
            console.error('[FluentRead] 打开快捷面板失败', error);
        });
        return;
    }
    anchoredPopup ??= createAnchoredPopup(floatingBallUi.uiContainer, floatingBallUi.shadowHost, {
        getUrl: () => browser.runtime.getURL('/popup.html'),
        request: () => browser.runtime.sendMessage({type: 'requestFloatingPopup'}),
        onOpenChange: open => floatingBallInstance?.setPopupOpen?.(open),
    });
    void anchoredPopup.toggle(anchor).catch((error: unknown) => {
        console.error('[FluentRead] 打开扩展快捷面板失败', error);
    });
}

/** 仅视频全屏时隐藏 Shadow 内的组件容器；宿主的 display 被基础样式锁定。 */
function subscribeFullscreenVisibility(ui: ShadowRootContentScriptUi<VueShadowMount>): () => void {
    const syncVisibility = () => {
        const fullscreenElement = getFullscreenElement(document);
        const isVideoFullscreen = fullscreenElement != null
            && (fullscreenElement.tagName === 'VIDEO' || fullscreenElement.matches('video') || fullscreenElement.querySelector('video') !== null);
        if (isVideoFullscreen) {
            closePopup();
            ui.uiContainer.style.setProperty('display', 'none', 'important');
        } else {
            ui.uiContainer.style.removeProperty('display');
        }
    };
    const removeListener = onFullscreenChange(document, syncVisibility, true);
    syncVisibility();
    return () => {
        removeListener();
        ui.uiContainer.style.removeProperty('display');
    };
}

/** 创建并挂载悬浮球 */
export function mountFloatingBall(ctx?: ContentScriptContext, highlightPort?: FloatingBallHighlightPort) {
  if (ctx) contentScriptContext = ctx;
  if (highlightPort !== undefined) floatingBallHighlightPort = highlightPort;
  // DOM 就绪查询会触发恢复；先撤销已断开实例的监听和订阅，不能让缓存句柄拦住新挂载。
  if (floatingBallUi && !floatingBallUi.shadowHost.isConnected) unmountFloatingBall();

  // 配置禁用悬浮球、当前站点在悬浮球禁用名单中，或已存在实例时都不创建
  if (config.disableFloatingBall || !isFloatingBallAllowedOnPage()
    || floatingBallUi || floatingBallInstance || mountingPromise) {
    return mountingPromise;
  }

  if (!contentScriptContext || contentScriptContext.isInvalid) return;
  // WXT 创建过程不支持取消；限制重叠创建，避免连续切换时积累无限挂起的资源。
  if (unfinishedMounts >= 2) {
    const shouldNotify = !retryMountWhenAvailable;
    retryMountWhenAvailable = true;
    if (shouldNotify) {
      try {announceMountWait();} catch (error) {console.error('[FluentRead] 悬浮球恢复提示失败', error);}
    }
    if (!deferredMount) {
      let resolve!: (value: Promise<FloatingBallExposed | null> | null) => void;
      const promise = new Promise<FloatingBallExposed | null>(settle => { resolve = settle; });
      deferredMount = {promise, resolve};
    }
    return deferredMount.promise;
  }
  retryMountWhenAvailable = false;

  const ballPosition = config.floatingBallPosition || 'right';
  const requestId = ++mountRequestId;
  // 更新配置
  config.floatingBallPosition = ballPosition;
  // 展示契约是响应式对象，设置页改动无需重新挂载即可同步到已显示的悬浮球。
  const presentation = reactive(readPresentation(config));
  floatingBallPresentation = presentation;
  const displayMode = reactive(readDisplayModeState(config));
  const commandPaletteState = reactive({available: isCommandPaletteEntryAvailable(config)});
  const manga = reactive<MangaTranslationStatus>({available: false, active: false, pending: false, errors: 0});
  const unsubscribeManga = subscribeMangaTranslation(status => Object.assign(manga, status));
  let mangaStopped = false;
  const stopManga = () => {if (!mangaStopped) {mangaStopped = true; unsubscribeManga();}};
  unsubscribeMangaTranslation = stopManga;
  const mangaReadingState = reactive({open:false});
  const unsubscribeReading = subscribeMangaReading(open => {mangaReadingState.open = open;});
  let readingStopped = false;
  const stopReading = () => {if (!readingStopped) {readingStopped = true; unsubscribeReading();}};
  unsubscribeMangaReading = stopReading;
  const activeHighlightPort = floatingBallHighlightPort;
  const highlight = activeHighlightPort
    ? reactive<FloatingBallHighlightStatus>({available: activeHighlightPort.isSupported(), active: activeHighlightPort.isActive()})
    : undefined;
  const unsubscribeHighlight = activeHighlightPort
    ? activeHighlightPort.subscribe(active => {highlight!.active = active;})
    : undefined;
  let highlightStopped = false;
  const stopHighlight = () => {if (!highlightStopped) {highlightStopped = true; unsubscribeHighlight?.();}};
  unsubscribeInformationHighlight = stopHighlight;

  unfinishedMounts += 1;
  // 并行预热 FloatingBall 分块，配合 Shadow UI 的 __FLUENTREAD_LAZY_CSS__ 热追加监听确保首帧即带完整样式。
  void loadFloatingBallModule().catch(() => undefined);
  let creation: ReturnType<typeof createVueShadowUi>;
  try {creation = createVueShadowUi(contentScriptContext, {
    name: 'fluent-read-floating-ball-ui',
    hostId: 'fluent-read-floating-ball-container',
    component: FloatingBallLazyHost,
    props: {
      position: ballPosition,
      verticalPosition: config.floatingBallVerticalPosition,
      showMenu: true,
      logoUrl: browser.runtime.getURL('/icon/128.png'),
      initialTranslating: isFullPageTranslationActive(),
      initialTranslationStatus: getTranslationToolbarStatus(),
      presentation,
      displayMode,
      onDisplayModeToggle: (event: MouseEvent) => { void toggleDisplayMode(event); },
      commandPaletteState,
      commandPaletteShortcut: getCommandPaletteShortcutLabel(config),
      onCommandPaletteClick: openCommandPaletteFromBall,
      manga,
      mangaReadingState,
      ...(highlight && activeHighlightPort ? {
        highlight,
        onHighlightToggle: (event: MouseEvent) => { if (event.isTrusted) activeHighlightPort.toggle(event); },
      } : {}),
      onMangaToggle: (event: MouseEvent) => { if (event.isTrusted) openMangaEntry(); },
      onMangaReading: (event: MouseEvent) => {if(event.isTrusted)openMangaReading(event);},
      onSettingsClick: (event: MouseEvent) => openPopup(event),
      canHideOnSite: getSiteBaseDomain(currentPageHref()) !== null,
      onHideMenuOpen: () => closePopup(),
      onHide: hideFloatingBall,
      // 两个坐标字段必须一起提交，避免连续拖动或跨页面保存时只留下其中一个。
      onPositionChanged: (newPosition: 'left' | 'right', verticalPosition: number) => {
        closePopup();
        void requestConfigPatch(
          {floatingBallPosition: newPosition, floatingBallVerticalPosition: verticalPosition},
          browser.runtime.sendMessage.bind(browser.runtime),
        ).catch((error: unknown) => console.error('Failed to save config:', error));
      },
      // 添加翻译状态变化事件监听
      onTranslationToggle: (isTranslating: boolean) => {
        if (isTranslating === isFullPageTranslationActive()) return;

        if (isTranslating) {
          autoTranslateEnglishPage();
        } else {
          restoreOriginalContent();
        }
      },
    },
    // 宿主页可以向开放的 Shadow Tree 派发合成点击，因此翻译、设置和位置控件必须留在 closed 边界内。
    mode: 'closed',
  });} catch (error) {
    stopManga();
    if (unsubscribeMangaTranslation === stopManga) unsubscribeMangaTranslation = null;
    stopReading();
    if (unsubscribeMangaReading === stopReading) unsubscribeMangaReading = null;
    stopHighlight();
    if (unsubscribeInformationHighlight === stopHighlight) unsubscribeInformationHighlight = null;
    if (floatingBallPresentation === presentation) floatingBallPresentation = null;
    console.error('[FluentRead] 悬浮球挂载失败', error);
    finishMountAttempt();
    return Promise.resolve(null);
  }
  const request = creation.then((ui) => {
    // 异步挂载返回时重新核对请求所有权，禁止已禁用的旧实例回到页面。
    if (requestId !== mountRequestId || config.disableFloatingBall || !isFloatingBallAllowedOnPage()) {
      ui.remove();
      return null;
    }

    floatingBallUi = ui;
    clearMountWaitNotice();
    // 单例门禁保证没有活动实例；重建前的统一卸载已经释放所有旧订阅。
    removeFullscreenListener = subscribeFullscreenVisibility(ui);
    // 订阅只服务当前实例；迟到的旧订阅不得继续写回已被替换的展示契约，未变更字段跳过写入。
    let previousSide = config.floatingBallPosition;
    let previousVertical = config.floatingBallVerticalPosition;
    let previousCompact = config.floatingBallCompact;
    unsubscribePresentationConfig = subscribeConfig((nextConfig) => {
      if (floatingBallPresentation !== presentation) return;
      const nextPresentation = readPresentation(nextConfig);
      const nextDisplayMode = readDisplayModeState(nextConfig);
      const nextPaletteAvailable = isCommandPaletteEntryAvailable(nextConfig);
      const positionChanged = nextConfig.floatingBallPosition !== previousSide
        || nextConfig.floatingBallVerticalPosition !== previousVertical;
      const presentationChanged = (Object.keys(nextPresentation) as Array<keyof FloatingBallPresentation>)
        .some(key => !Object.is(nextPresentation[key], presentation[key]));
      const displayModeChanged = (Object.keys(nextDisplayMode) as Array<keyof FloatingBallDisplayModeState>)
        .some(key => !Object.is(nextDisplayMode[key], displayMode[key]));
      const anchorChanged = positionChanged
        || nextConfig.floatingBallCompact !== previousCompact
        || nextPresentation.clickAction !== presentation.clickAction
        || nextPresentation.toolsDisplay !== presentation.toolsDisplay
        || nextPresentation.settingsEntryVisible !== presentation.settingsEntryVisible
        || nextPresentation.defaultMargin !== presentation.defaultMargin
        || nextPresentation.popoutMargin !== presentation.popoutMargin
        || nextPaletteAvailable !== commandPaletteState.available;
      if (anchorChanged) closePopup();
      previousSide = nextConfig.floatingBallPosition;
      previousVertical = nextConfig.floatingBallVerticalPosition;
      previousCompact = nextConfig.floatingBallCompact;
      if (presentationChanged) Object.assign(presentation, nextPresentation);
      if (displayModeChanged) Object.assign(displayMode, nextDisplayMode);
      if (nextPaletteAvailable !== commandPaletteState.available) commandPaletteState.available = nextPaletteAvailable;
      if (positionChanged) {
        floatingBallInstance?.setPosition?.(nextConfig.floatingBallPosition, nextConfig.floatingBallVerticalPosition);
      }
    });
    floatingBallInstance = (ui.mounted?.instance as FloatingBallExposed | null | undefined) ?? null;
    if (floatingBallInstance) {
      const instance = floatingBallInstance;
      unsubscribeFullPageTranslationProgress = subscribeFullPageTranslationProgress((progress) => {
        if (floatingBallInstance === instance) instance.setTranslationState(progress.active);
      });
      unsubscribeTranslationToolbarStatus = subscribeTranslationToolbarStatus((status) => {
        if (floatingBallInstance === instance) instance.setTranslationStatus(status);
      });
    }

    return floatingBallInstance;
  }).catch((error: unknown) => {
    console.error('[FluentRead] 悬浮球挂载失败', error);
    return null;
  }).finally(() => {
    if (!floatingBallUi || requestId !== mountRequestId) {
      stopManga();
      stopReading();
      if (unsubscribeMangaTranslation === stopManga) unsubscribeMangaTranslation = null;
      if (unsubscribeMangaReading === stopReading) unsubscribeMangaReading = null;
      stopHighlight();
      if (unsubscribeInformationHighlight === stopHighlight) unsubscribeInformationHighlight = null;
      if (floatingBallPresentation === presentation) floatingBallPresentation = null;
    }
    if (requestId === mountRequestId) mountingPromise = null;
    finishMountAttempt();
  });
  if (requestId === mountRequestId) mountingPromise = request;
  return request;
}

/**
 * 卸载悬浮球
 */
export function unmountFloatingBall() {
  // 先使仍在等待的挂载失效，再释放当前实例，避免迟到的 Promise 重新写回句柄。
  mountRequestId++;
  mountingPromise = null;
  retryMountWhenAvailable = false;
  deferredMount?.resolve(null);
  deferredMount = null;
  clearMountWaitNotice();
  anchoredPopup?.close();
  userscriptPopupOpen = false;
  anchoredPopup = null;
  lastPopupAnchor = null;
  unsubscribeMangaTranslation?.();
  unsubscribeMangaTranslation = null;
  unsubscribeMangaReading?.();
  unsubscribeMangaReading = null;
  unsubscribeInformationHighlight?.();
  unsubscribeInformationHighlight = null;
  unsubscribeFullPageTranslationProgress?.();
  unsubscribeFullPageTranslationProgress = null;
  unsubscribeTranslationToolbarStatus?.();
  unsubscribeTranslationToolbarStatus = null;
  unsubscribePresentationConfig?.();
  unsubscribePresentationConfig = null;
  removeFullscreenListener?.();
  removeFullscreenListener = null;
  floatingBallPresentation = null;
  if (floatingBallUi || floatingBallInstance) {
    floatingBallUi?.remove();
    floatingBallUi = null;
    floatingBallInstance = null;
  }
}
