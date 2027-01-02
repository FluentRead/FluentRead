/**
 * @file src/features/full-page-translation/content/progressPanel.ts
 * 文件职责：管理全文翻译进度面板在内容页中的按需异步 Shadow UI 生命周期，并依据配置开关、翻译活动状态和请求代次决定保留或清理挂载结果。
 * 主要内容：在空闲页面仅订阅内存进度源而不创建 Shadow Root 或静态引入 Vue 面板；首次进入活跃或失败进度时动态导入面板组件并创建 Shadow UI，维护单例句柄、mountRequestId 所有权校验、重试提示以及卸载与弹窗提示清理。
 * 模块边界：该文件不计算进度也不渲染面板内容；状态发布归 progress.ts，视觉和关闭行为归 TranslationProgressPanel.vue，何时启用由 content composition root 和配置服务控制。
 */
import type {Component} from 'vue';
import {config} from '@/src/services/config/store';
import type { ContentScriptContext } from 'wxt/utils/content-script-context';
import type { ShadowRootContentScriptUi } from 'wxt/utils/content-script-ui/shadow-root';
import {createVueShadowUi, type VueShadowMount} from '@/src/platform/shadow-ui';
import {syncModalTranslationHint} from '../ui/modalProgressHint';
import {normalizeUiLanguage, translate} from '@/src/core/i18n';
import {dismissPageNotice, showPageNotice} from '@/src/features/page-notice/public';
import {
  getFullPageTranslationProgress,
  subscribeFullPageTranslationProgress,
  type FullPageTranslationProgress,
} from '../progress';

let progressPanelInstance: unknown = null;
let progressPanelUi: ShadowRootContentScriptUi<VueShadowMount> | null = null;
let mountingPromise: Promise<unknown | null> | null = null;
let mountRequestId = 0;
let contentScriptContext: ContentScriptContext | null = null;
let mountRequested = false;
let unfinishedMounts = 0;
let retryWhenAvailable = false;
let loadedProgressPanelComponent: Component | null = null;
let unsubscribeProgress: (() => void) | null = null;
const MOUNT_WAIT_NOTICE = 'translation-progress-mount-wait';
let removeWaitVisibility: (() => void) | null = null;

function shouldRealizeProgressPanel(
  progress: Pick<FullPageTranslationProgress, 'active' | 'failed'>,
): boolean {
  return progress.active && (config.translationProgressPanelEnabled === true || Number(progress.failed) > 0);
}

function detachDisconnectedPanel(): void {
  if (progressPanelUi?.shadowHost && !progressPanelUi.shadowHost.isConnected) {
    progressPanelUi.remove();
    progressPanelUi = null;
    progressPanelInstance = null;
  }
}

function clearWaitNotice(): void {
  const remove = removeWaitVisibility;
  removeWaitVisibility = null;
  try {remove?.();} catch (error) {console.error('[FluentRead] 翻译进度面板恢复提示清理失败', error);}
  try {dismissPageNotice(MOUNT_WAIT_NOTICE);} catch (error) {console.error('[FluentRead] 翻译进度面板恢复提示清理失败', error);}
}

function announceMountWait(): void {
  const show = () => {
    try {showPageNotice(translate('fullPage.progress.mountPending', normalizeUiLanguage(config.uiLanguage)), 'error', {key: MOUNT_WAIT_NOTICE, durationMs: 10_000});}
    catch (error) {console.error('[FluentRead] 翻译进度面板恢复提示失败', error);}
  };
  if (document.visibilityState !== 'hidden') {show(); return;}
  let active = true;
  const reveal = () => {
    if (!active || document.visibilityState === 'hidden') return;
    const remove = removeWaitVisibility;
    removeWaitVisibility = null;
    try {remove?.();} catch (error) {console.error('[FluentRead] 翻译进度面板恢复提示清理失败', error);}
    if (mountRequested && config.on !== false && shouldRealizeProgressPanel(getFullPageTranslationProgress()) && !progressPanelUi) show();
  };
  document.addEventListener('visibilitychange', reveal);
  removeWaitVisibility = () => {active = false; document.removeEventListener('visibilitychange', reveal);};
}

function finishMountAttempt(): void {
  unfinishedMounts -= 1;
  if (retryWhenAvailable && unfinishedMounts < 2 && mountRequested && config.on !== false) {
    retryWhenAvailable = false;
    void mountTranslationProgressPanel();
  }
}

function realizeTranslationProgressPanel(targetContext: ContentScriptContext): Promise<unknown | null> | null {
  if (progressPanelUi || progressPanelInstance || mountingPromise) {
    return mountingPromise;
  }
  // WXT 创建不可取消；允许新一代越过一个卡住的旧请求，但限制重叠数量。
  if (unfinishedMounts >= 2) {
    const shouldNotify = !retryWhenAvailable;
    retryWhenAvailable = true;
    if (shouldNotify) {
      try {announceMountWait();} catch (error) {console.error('[FluentRead] 翻译进度面板恢复提示失败', error);}
    }
    return null;
  }
  retryWhenAvailable = false;
  const requestId = ++mountRequestId;
  unfinishedMounts += 1;

  const createPanel = (component: Component): Promise<unknown | null> => {
    if (requestId !== mountRequestId || !mountRequested || config.on === false || !shouldRealizeProgressPanel(getFullPageTranslationProgress()) || targetContext.isInvalid) {
      return Promise.resolve(null);
    }
    let creation: ReturnType<typeof createVueShadowUi>;
    try {
      creation = createVueShadowUi(targetContext, {
        name: 'fluent-read-translation-progress-ui',
        // 保留旧版 host id，继续兼容既有 DOM 排除规则和自动化定位。
        hostId: 'fluent-read-translation-status-container',
        component,
        zIndex: 2_147_483_645,
      });
    } catch (error) {
      console.error('[FluentRead] 翻译进度面板挂载失败', error);
      return Promise.resolve(null);
    }
    return creation.then((ui) => {
      if (requestId !== mountRequestId || config.on === false || !shouldRealizeProgressPanel(getFullPageTranslationProgress())) {
        ui.remove();
        return null;
      }
      progressPanelUi = ui;
      progressPanelInstance = ui.mounted?.instance ?? null;
      clearWaitNotice();
      return progressPanelInstance;
    });
  };

  const request = (loadedProgressPanelComponent
    ? createPanel(loadedProgressPanelComponent)
    : import('@/src/features/full-page-translation/ui/TranslationProgressPanel.vue').then((mod) => {
      loadedProgressPanelComponent = mod.default;
      return createPanel(loadedProgressPanelComponent);
    })
  ).catch((error) => {
    console.error('[FluentRead] 翻译进度面板挂载失败', error);
    return null;
  }).finally(() => {
    if (requestId === mountRequestId) mountingPromise = null;
    finishMountAttempt();
  });
  if (requestId === mountRequestId) mountingPromise = request;
  return request;
}

/** 空闲页只保持轻量内存订阅；已挂载的 Shadow 宿主若从文档脱离，或已满足按需挂载条件但尚未创建 UI，则视为待恢复挂载。 */
export function isTranslationProgressPanelMounted(): boolean {
  if (!mountRequested || !unsubscribeProgress) return false;
  if (progressPanelUi?.shadowHost && !progressPanelUi.shadowHost.isConnected) return false;
  if (!progressPanelUi && !mountingPromise && shouldRealizeProgressPanel(getFullPageTranslationProgress())) return false;
  return true;
}

export function mountTranslationProgressPanel(ctx?: ContentScriptContext) {
  if (ctx) contentScriptContext = ctx;
  detachDisconnectedPanel();
  mountRequested = config.on !== false;
  if (!mountRequested) {
    return mountingPromise;
  }
  if (!contentScriptContext || contentScriptContext.isInvalid) return;
  if (!unsubscribeProgress) {
    let initialDelivery = true;
    unsubscribeProgress = subscribeFullPageTranslationProgress((nextProgress) => {
      if (initialDelivery) return;
      if (shouldRealizeProgressPanel(nextProgress)) {
        void mountTranslationProgressPanel();
      }
    });
    initialDelivery = false;
  }
  if (!shouldRealizeProgressPanel(getFullPageTranslationProgress())) {
    return mountingPromise;
  }
  return realizeTranslationProgressPanel(contentScriptContext);
}

export function unmountTranslationProgressPanel(): void {
  syncModalTranslationHint(null, 'none', false);
  mountRequested = false;
  retryWhenAvailable = false;
  clearWaitNotice();
  unsubscribeProgress?.();
  unsubscribeProgress = null;
  mountRequestId += 1;
  mountingPromise = null;
  progressPanelUi?.remove();
  progressPanelUi = null;
  progressPanelInstance = null;
}
