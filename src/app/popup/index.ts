/**
 * @file src/app/popup/index.ts
 * 文件职责：连接 Popup HTML 的零唤醒 session 视图模型读取（或缺失时的无框架预唤醒）与应用组装入口。
 * 主要内容：加载尺寸和皮肤样式；顶层与授权后的嵌入页优先复用 `storage.session['fr_popup_vm_v1']` 预取候选界面而不唤醒 MV3 Service Worker；仅在环境缺少 `storage.session` 时回退 `popupStartup` 预唤醒；页内 iframe 严格先完成 `authorizeFloatingPopup` 授权再触碰存储或配置。
 * 模块边界：提示只用于模块预取，不缓存、不渲染、不写入；未经授权的嵌入页不读取 `storage.session` 也不导入挂载模块，mount.ts 从已校验视图模型决定实际界面。
 */
import './popup.css';
import {createPopupStartupFeedback} from './startupFeedback';
import '@/src/ui/styles/popup-interface-core.css';
import {isEmbeddedPopup, isPopupSurfaceActive, observeEmbeddedPopupSize, preparePopupSurface} from './embedded';
import {POPUP_VIEW_MODEL_STORAGE_KEY, isValidPopupViewModel} from '@/src/core/config/popupViewModel';

type PopupRuntime = {
  sendMessage(message: unknown, callback?: (response: unknown) => void): Promise<unknown> | void;
  getManifest?: () => {version?: string};
  lastError?: unknown;
};

type PopupSessionStorage = {
  get?(key: string, callback?: (result: Record<string, unknown>) => void): Promise<Record<string, unknown>> | void;
};

type PopupStartupGlobals = typeof globalThis & {
  browser?: {runtime?: PopupRuntime; storage?: {session?: PopupSessionStorage}};
  chrome?: {runtime?: PopupRuntime; storage?: {session?: PopupSessionStorage}};
  __fluentReadPopupWarmup?: Promise<unknown>;
  __fluentReadPopupVmRead?: Promise<unknown>;
};

function readManifestVersion(globals: PopupStartupGlobals): string | undefined {
  try {
    const version = globals.browser?.runtime?.getManifest?.()?.version
      ?? globals.chrome?.runtime?.getManifest?.()?.version;
    return typeof version === 'string' && version ? version : undefined;
  } catch {
    return undefined;
  }
}

function prefetchRoute(setupCompleted: boolean): void {
  if (setupCompleted) void import('./PopupApp.vue').catch(() => {});
  else void import('./PopupOnboarding.vue').catch(() => {});
}

function prepareRoute(response: unknown): void {
  const result = response as {success?: boolean; uiLanguageSetupCompleted?: boolean} | null;
  if (result?.success !== true) return;
  if (typeof result.uiLanguageSetupCompleted === 'boolean') {
    prefetchRoute(result.uiLanguageSetupCompleted);
  }
}

function startSessionVmRead(globals: PopupStartupGlobals): Promise<unknown> | undefined {
  if (globals.__fluentReadPopupVmRead) return globals.__fluentReadPopupVmRead;
  const browserSession = globals.browser?.storage?.session;
  if (typeof browserSession?.get === 'function') {
    globals.__fluentReadPopupVmRead = Promise.resolve(browserSession.get(POPUP_VIEW_MODEL_STORAGE_KEY))
      .then(result => (result && typeof result === 'object' ? result[POPUP_VIEW_MODEL_STORAGE_KEY] : undefined))
      .catch(() => undefined);
    return globals.__fluentReadPopupVmRead;
  }
  const chromeSession = globals.chrome?.storage?.session;
  if (typeof chromeSession?.get === 'function') {
    const chromeRuntime = globals.chrome?.runtime;
    globals.__fluentReadPopupVmRead = new Promise(resolve => {
      let settled = false;
      const finish = (value: unknown) => {
        if (settled) return;
        settled = true;
        resolve(value && typeof value === 'object' ? (value as Record<string, unknown>)[POPUP_VIEW_MODEL_STORAGE_KEY] : undefined);
      };
      const maybePromise: unknown = chromeSession.get!(POPUP_VIEW_MODEL_STORAGE_KEY, result => {
        if (chromeRuntime?.lastError) {
          finish(undefined);
          return;
        }
        finish(result);
      });
      if (maybePromise && typeof (maybePromise as Promise<unknown>).then === 'function') {
        (maybePromise as Promise<unknown>).then(finish, () => finish(undefined));
      }
    }).catch(() => undefined);
    return globals.__fluentReadPopupVmRead;
  }
  return undefined;
}

function wakePopupWorker(): void {
  const globals = globalThis as PopupStartupGlobals;
  try {
    const vmRead = startSessionVmRead(globals);
    if (vmRead) {
      const extVersion = readManifestVersion(globals);
      void vmRead.then(raw => {
        if (isValidPopupViewModel(raw, extVersion)) {
          prefetchRoute(raw.uiLanguageSetupCompleted);
        }
      }).catch(() => {});
      return;
    }
    const message = {type: 'popupStartup'};
    if (globals.__fluentReadPopupWarmup) {
      void globals.__fluentReadPopupWarmup.then(prepareRoute).catch(() => {});
    } else if (globals.browser?.runtime) {
      void Promise.resolve(globals.browser.runtime.sendMessage(message)).then(prepareRoute).catch(() => {});
    } else if (globals.chrome?.runtime) {
      const runtime = globals.chrome.runtime;
      runtime.sendMessage(message, (response: unknown) => { if (!runtime.lastError) prepareRoute(response); });
    }
  } catch {
    // 正常配置读取负责失败与回退；预唤醒失败不能阻断挂载。
  }
}

export async function mountPopupApp(selector: string): Promise<void> {
  if (isEmbeddedPopup() && (!await preparePopupSurface() || !isPopupSurfaceActive())) return;
  wakePopupWorker();
  const feedback = createPopupStartupFeedback(selector);
  try {
    const {mountPreparedPopupApp} = await import('./mount');
    if (!isPopupSurfaceActive()) {feedback.dispose();return;}
    await mountPreparedPopupApp(selector);
    feedback.dispose();
    if (isEmbeddedPopup()) observeEmbeddedPopupSize();
  } catch {feedback.fail();}
}
