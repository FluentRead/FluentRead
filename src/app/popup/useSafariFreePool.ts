/**
 * @file src/app/popup/useSafariFreePool.ts
 * 文件职责：封装 Safari 免费翻译池在 Popup 内的授权读取、实时监听与点击同步授权编排。
 * 主要内容：维护免费池可用状态与错误文案，按配置与会话活跃度刷新许可快照，监听扩展权限变更、窗口聚焦与页面可见性并在点击翻译前同步请求权限、复验当前标签页与许可身份后执行页面动作。
 * 模块边界：只编排 Popup 的 Safari 免费池状态与授权前校验，不读写配置存储，也不直接操作标签页消息；页面动作与上下文失效由调用方通过回调注入。
 */
import {computed, onMounted, onUnmounted, ref, shallowRef, watch, type ComputedRef, type Ref} from 'vue';
import {services} from '@/src/core/config/catalog/services';
import {FREE_TRANSLATION_PROVIDERS} from '@/src/core/config/freeTranslation';
import type {PopupViewModelV1} from '@/src/core/config/popupViewModel';
import {waitForSettingsTask} from '@/src/features/settings/model/taskWait';
import type {useSettingsActionContext} from '@/src/features/settings/model/useSettingsActionContext';
import {browserCapabilities} from '@/src/platform/browser/capabilities';
import {
  readFreePoolAccess,
  requestFreeProviderAccess,
  subscribeFreeProviderAccessChanges,
  type FreePoolAccess,
} from '@/src/platform/browser/freeProviderPermissions';
import type {PopupPageState} from './pageActions';

export type SafariFreePoolPageAction = 'toggle' | 'section' | 'retry';

export interface UseSafariFreePoolOptions {
  config: Ref<Pick<PopupViewModelV1, 'on' | 'from' | 'to' | 'service' | 'freeTranslationOrder'>>;
  popupContext: ReturnType<typeof useSettingsActionContext>;
  pageContext: ReturnType<typeof useSettingsActionContext>;
  pageState: PopupPageState;
  pageRenderRevision: Ref<number>;
  pageTranslated: Ref<boolean>;
  currentPdfSource: ComputedRef<string | null>;
  currentSiteExtensionDisabled: ComputedRef<boolean>;
  translating: Ref<boolean>;
  invalidatePageActions: () => void;
  executePageAction: (action: SafariFreePoolPageAction) => Promise<void> | void;
  t: (key: string, params?: Record<string, string | number>) => string;
  translateLegacy: (text: string) => string;
}

export function useSafariFreePool(options: UseSafariFreePoolOptions) {
  const {
    config,
    popupContext,
    pageContext,
    pageState,
    pageRenderRevision,
    pageTranslated,
    currentPdfSource,
    currentSiteExtensionDisabled,
    translating,
    invalidatePageActions,
    executePageAction,
    t,
    translateLegacy,
  } = options;

  const safariFreePool = computed(() => browserCapabilities.browser === 'safari' && config.value.service === services.freeTranslation);
  const freePoolAccess = shallowRef<FreePoolAccess | null>(null);
  const freePoolLoading = ref(false);
  const freePoolBusy = ref(false);
  const freePoolError = ref<'' | 'safari.freePool.error' | 'safari.freePool.requestDenied'>('');
  let freePoolGeneration = 0;
  let freePoolReadController: AbortController | undefined;
  let freePoolRefreshQueued = false;
  let stopFreePoolEvents: (() => void) | undefined;

  const freePoolStatus = computed(() => {
    if (freePoolLoading.value || freePoolBusy.value) return t('safari.freePool.loading');
    if (freePoolError.value) return t(freePoolError.value);
    const access = freePoolAccess.value;
    if (access?.grantedIds.length) {
      return t('safari.freePool.availableCount', {count: access.grantedIds.length, total: config.value.freeTranslationOrder.length});
    }
    const provider = FREE_TRANSLATION_PROVIDERS.find(item => item.id === access?.preferredGrant?.id);
    return t('safari.freePool.needsAccess', {provider: provider ? translateLegacy(provider.label) : ''});
  });

  // 仅在无可用授权线路或权限异常/拒绝时提示；已有可用线路时保持与其他浏览器一致的简洁主界面。
  const safariFreePoolNoticeVisible = computed(() => safariFreePool.value && (
    Boolean(freePoolError.value)
    || (freePoolAccess.value != null && freePoolAccess.value.grantedIds.length === 0)
  ));

  function refreshFreePoolAccess(clearError = true, preserveReady = false): void {
    const generation = ++freePoolGeneration;
    const current = popupContext.capture();
    const shouldRead = popupContext.active.value && safariFreePool.value;
    const keepReady = preserveReady && shouldRead && freePoolAccess.value !== null;
    freePoolReadController?.abort();
    freePoolReadController = undefined;
    // 焦点回程只复查已有快照，不在 pointerdown 与 click 之间禁用已经就绪的按钮。
    if (!keepReady) freePoolAccess.value = null;
    if (clearError) freePoolError.value = '';
    freePoolBusy.value = false;
    freePoolRefreshQueued = false;
    freePoolLoading.value = shouldRead && !keepReady;
    if (!shouldRead) return;
    const controller = new AbortController();
    freePoolReadController = controller;
    void waitForSettingsTask(readFreePoolAccess(config.value.freeTranslationOrder, {signal: controller.signal}), controller.signal, 10_000, t('safari.freePool.error'))
      .then(access => {
        if (current() && generation === freePoolGeneration) freePoolAccess.value = access;
      })
      .catch(() => {
        if (current() && generation === freePoolGeneration) {
          freePoolAccess.value = null;
          freePoolError.value = 'safari.freePool.error';
        }
      })
      .finally(() => {
        if (generation === freePoolGeneration) freePoolLoading.value = false;
      });
  }

  watch(
    () => [popupContext.active.value, popupContext.revision.value, safariFreePool.value, config.value.freeTranslationOrder.join('\0')],
    () => refreshFreePoolAccess(),
    {flush: 'sync', immediate: true},
  );

  function freePoolAccessChanged(change: 'added' | 'removed' = 'added', preserveReady = false): void {
    // 自己授权时的 added/focus 不能淘汰最初点击；removed 始终取消迟到的继续操作。
    if (change === 'added' && freePoolBusy.value) {
      freePoolRefreshQueued = true;
      return;
    }
    if (change === 'removed' && freePoolBusy.value) invalidatePageActions();
    refreshFreePoolAccess(true, change === 'added' && preserveReady);
  }
  function freePoolPageFocused(): void {
    freePoolAccessChanged('added', true);
  }
  function freePoolPageVisible(): void {
    if (document.visibilityState === 'visible') freePoolPageFocused();
  }

  onMounted(() => {
    if (browserCapabilities.browser !== 'safari') return;
    stopFreePoolEvents = subscribeFreeProviderAccessChanges(freePoolAccessChanged);
    window.addEventListener('focus', freePoolPageFocused);
    document.addEventListener('visibilitychange', freePoolPageVisible);
  });
  onUnmounted(() => {
    stopFreePoolEvents?.();
    window.removeEventListener('focus', freePoolPageFocused);
    document.removeEventListener('visibilitychange', freePoolPageVisible);
  });

  function finishFreePoolAction(generation: number): void {
    if (generation !== freePoolGeneration) return;
    freePoolBusy.value = false;
    if (freePoolRefreshQueued) refreshFreePoolAccess(false, true);
  }

  function runPageWithFreePoolAccess(action: SafariFreePoolPageAction): Promise<void> | void {
    const run = () => executePageAction(action);
    // 恢复原文与打开 PDF 阅读器不产生新的免费池请求，不能被授权状态阻挡。
    if ((action === 'toggle' && (pageTranslated.value || currentPdfSource.value)) || !safariFreePool.value) return run();
    if (!pageContext.active.value || !config.value.on || translating.value || pageState.savingRule || currentSiteExtensionDisabled.value
      || freePoolBusy.value || freePoolLoading.value) return;
    const access = freePoolAccess.value;
    const provider = access?.grantedIds.length ? undefined : access?.preferredGrant;
    if (!access || (!access.grantedIds.length && !provider)) {
      freePoolError.value = 'safari.freePool.error';
      return;
    }
    const current = pageContext.capture();
    const owner = config.value;
    const render = pageRenderRevision.value;
    // 点击持有独立读取代次；旧焦点查询的成功、失败和 finally 都不能接管本次操作。
    freePoolReadController?.abort();
    const generation = ++freePoolGeneration;
    const controller = new AbortController();
    freePoolReadController = controller;
    const identity = [owner.service, owner.from, owner.to, owner.freeTranslationOrder.join('\0'), pageState.tabId, pageState.url];
    const owns = () => current() && generation === freePoolGeneration && config.value === owner && render === pageRenderRevision.value
      && identity.every((value, index) => value === [owner.service, owner.from, owner.to, owner.freeTranslationOrder.join('\0'), pageState.tabId, pageState.url][index]);
    let request: Promise<boolean> | undefined;
    // request 必须在实际 click 中同步调用；此处之前不能 await、查询标签页或转交 background。
    freePoolBusy.value = true;
    freePoolLoading.value = false;
    freePoolError.value = '';
    try {
      if (provider) request = requestFreeProviderAccess(provider.id);
    } catch {
      if (owns()) {
        freePoolError.value = 'safari.freePool.error';
        freePoolBusy.value = false;
      }
      return;
    }
    return (async () => {
      try {
        if (request && !await request) {
          if (owns()) freePoolError.value = 'safari.freePool.requestDenied';
          return;
        }
        if (!owns()) return;
        // 展示中的旧 grant 不授权翻译；先读当前许可，失败时也不继续展示旧 grant。
        freePoolAccess.value = null;
        const refreshed = await waitForSettingsTask(readFreePoolAccess(owner.freeTranslationOrder, {signal: controller.signal}), controller.signal, 10_000, t('safari.freePool.error'));
        if (!owns()) return;
        freePoolAccess.value = refreshed;
        if (provider ? !refreshed.grantedIds.includes(provider.id) : !refreshed.grantedIds.length) {
          freePoolError.value = 'safari.freePool.requestDenied';
          return;
        }
        freePoolError.value = '';
        // pageActions 仍复验实际标签页；授权等待中导航不能把旧翻译意图移交到新网页。
        return await run();
      } catch {
        if (owns()) freePoolError.value = 'safari.freePool.error';
      } finally {
        finishFreePoolAction(generation);
      }
    })();
  }

  return {
    safariFreePool,
    safariFreePoolNoticeVisible,
    freePoolAccess,
    freePoolLoading,
    freePoolBusy,
    freePoolError,
    freePoolStatus,
    runPageWithFreePoolAccess,
  };
}
