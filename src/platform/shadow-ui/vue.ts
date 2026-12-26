/**
 * @file src/platform/shadow-ui/vue.ts
 *
 * 文件职责：把 Vue 应用挂载到扩展创建的隔离 Shadow DOM，并注入跨 feature 基础样式、共享构造样式表令牌与 feature 明确提供的局部样式。
 * 主要内容：定义 VueShadowMount、VueShadowUiOptions 与 ShadowUiDefaults，通过 configureShadowUiDefaults 接收上层注入的共享设计令牌 CSS 与默认 App 配置回调；预计算模块级浮层与全视口基础 CSS 常量；在浏览器支持 constructable CSSStyleSheet 与 adoptedStyleSheets 时懒建并复用跨 ShadowRoot 共享的 sharedTokensSheet，并通过 CSS @layer 保持与 feature 局部样式完全一致的层叠优先级，在旧环境或测试 DOM 中自动降级为内联 CSS 拼接；异步创建前后检查扩展上下文并释放失败构建资源。
 * 模块边界：本文件属于 platform 基础设施边界，只封装浏览器、网络、存储上下文或 Shadow DOM 机制；不静态依赖 src/ui，不决定翻译业务策略，不直接实现 feature，业务层通过类型化端口消费这里的能力。
 */

import { createApp, type App as VueApp, type Component } from 'vue';
import type { ContentScriptContext } from 'wxt/utils/content-script-context';
import {
  createShadowRootUi,
  type ShadowRootContentScriptUi,
} from 'wxt/utils/content-script-ui/shadow-root';
import {getRootCssZoom} from '@/src/platform/dom/visualViewport';

export interface VueShadowMount {
  app: VueApp;
  instance: unknown;
}

export interface ShadowUiDefaults {
  /** 跨 ShadowRoot 复用的设计令牌 CSS 字符串（由应用组装层注入）。 */
  sharedTokensCss?: string;
  /** 当挂载选项未提供 configureApp 时执行的默认 Vue App 配置回调。 */
  defaultConfigureApp?: (app: VueApp, container: HTMLElement) => void;
}

export interface VueShadowUiOptions {
  name: string;
  hostId: string;
  component: Component;
  props?: Record<string, unknown> | ((container: HTMLElement) => Record<string, unknown>);
  zIndex?: number;
  mode?: 'open' | 'closed';
  /** 追加到当前 ShadowRoot 的 feature 样式；避免把 SFC 样式错误注入宿主页的 document。 */
  css?: string;
  /** 将当前 app 与本次挂载的自有容器交给调用方注册插件和组件；默认只安装基础 i18n。 */
  configureApp?: (app: VueApp, container: HTMLElement) => void;
  /** 让 Shadow UI 承载一个独立的全视口页面，而不是零尺寸浮层。 */
  viewport?: boolean;
  /** userscript 分层样式作用域：默认仅注入轻量 page 核心样式，完整 Options 传入 'options' 按需解压。 */
  cssScope?: 'page' | 'options';
  /** 是否把 :root 选择器映射到 :host（全视口页面默认启用，快捷面板等需要皮肤变量的浮层也可显式开启）。 */
  scopeRoot?: boolean;
  /** 控制浮层宿主定位；static 可避免在 Safari 中与外层 !important 定位覆盖冲突或额外建立层叠上下文。 */
  hostPosition?: 'relative' | 'static';
}

const SHADOW_FOUNDATION_PREFIX = '@layer fr-f,fr-t;@layer fr-f{:host{all:initial!important;display:block!important;position:';

const SHADOW_FOUNDATION_SUFFIX = 'contain:none!important;color-scheme:light dark;zoom:var(--fr-host-zoom,1)!important}html,body{width:0!important;height:0!important;margin:0!important;padding:0!important;overflow:visible!important}:host[data-fluent-read-viewport-ui="true"]{display:block!important;position:fixed!important;left:0!important;top:0!important;width:100vw!important;height:100vh!important;overflow:hidden!important;pointer-events:auto!important}:host[data-fluent-read-viewport-ui="true"]>div{width:100%!important;height:100%!important;overflow:hidden!important}:host([data-fluent-read-ui-suspended="true"]){visibility:hidden!important;pointer-events:none!important}*,*::before,*::after{box-sizing:border-box}}';

function buildShadowFoundationCss(viewport: boolean | undefined, hostPosition: 'relative' | 'static' | undefined, zIndex: number): string {
  if (viewport) {
    return `${SHADOW_FOUNDATION_PREFIX}fixed!important;left:0!important;top:0!important;width:100vw!important;height:100vh!important;overflow:hidden!important;z-index:${zIndex}!important;${SHADOW_FOUNDATION_SUFFIX}`;
  }
  const position = hostPosition === 'static' ? 'static' : 'relative';
  const zIndexRule = position === 'static' ? '' : `z-index:${zIndex}!important;`;
  return `${SHADOW_FOUNDATION_PREFIX}${position}!important;width:0!important;height:0!important;overflow:visible!important;${zIndexRule}${SHADOW_FOUNDATION_SUFFIX}`;
}

let layeredShadowTokensCss = '';
let defaultConfigureApp: ShadowUiDefaults['defaultConfigureApp'];
let sharedTokensSheet: CSSStyleSheet | null = null;
let sharedTokensSheetCtor: typeof CSSStyleSheet | null = null;
let sharedTokensSheetCss = '';

/** 由应用组装层注入共享 Shadow UI 设计令牌 CSS 与默认 Vue 插件装配器。 */
export function configureShadowUiDefaults(defaults: ShadowUiDefaults): void {
  if ('sharedTokensCss' in defaults) {
    const nextCss = defaults.sharedTokensCss ? `@layer fr-t{${defaults.sharedTokensCss}}` : '';
    if (nextCss !== layeredShadowTokensCss) {
      layeredShadowTokensCss = nextCss;
      sharedTokensSheet = null;
      sharedTokensSheetCtor = null;
      sharedTokensSheetCss = '';
    }
  }
  if ('defaultConfigureApp' in defaults) {
    defaultConfigureApp = defaults.defaultConfigureApp;
  }
}

const LAZY_CSS_HOOKED = Symbol.for('fluentread.lazyCssHooked');

interface LazyCssCachedEntry {
  raw: string;
  ctor: typeof CSSStyleSheet;
  sheet: CSSStyleSheet | null;
  shadowCss: string;
  documentCss?: string;
}

type LazyCssListener = (key: string, rawCss: string) => void;

interface LazyCssGlobals {
  __FLUENTREAD_LAZY_CSS__?: Map<string, string>;
  __FLUENTREAD_LAZY_CSS_CACHE__?: Map<string, LazyCssCachedEntry>;
  __FLUENTREAD_LAZY_CSS_LISTENERS__?: Set<LazyCssListener>;
}

function getOrCreateLazyCssMap(): Map<string, string> {
  const globals = globalThis as unknown as LazyCssGlobals;
  const map = globals.__FLUENTREAD_LAZY_CSS__ ??= new Map<string, string>();
  const marker = map as unknown as Record<symbol, boolean>;
  if (!marker[LAZY_CSS_HOOKED]) {
    const originalSet = Map.prototype.set.bind(map);
    marker[LAZY_CSS_HOOKED] = true;
    map.set = (key: string, value: string) => {
      const result = originalSet(key, value);
      if (value) {
        const listeners = globals.__FLUENTREAD_LAZY_CSS_LISTENERS__;
        if (listeners) {
          for (const listener of listeners) {
            try { listener(key, value); } catch { /* 单个失效界面不能阻断其他 ShadowRoot。 */ }
          }
        }
      }
      return result;
    };
  }
  return map;
}

const LAZY_CSS_AT_RULE_BLOCKS = /(\s*@(property|font-face)[\s\S]*?{[\s\S]*?})/gm;

function splitLazyShadowCss(css: string): {shadowCss: string; documentCss: string} {
  return {
    documentCss: Array.from(css.matchAll(LAZY_CSS_AT_RULE_BLOCKS), (match) => match[0]).join('').trim(),
    shadowCss: css.replace(LAZY_CSS_AT_RULE_BLOCKS, '').trim(),
  };
}

function appendLazyDocumentCss(key: string, documentCss: string): void {
  if (!documentCss) return;
  const host = document.head ?? document.documentElement;
  if (!host) return;
  if (typeof host.querySelector === 'function') {
    const existing = host.querySelector('style[data-fr-lazy-doc-css]')
      ? Array.from(host.querySelectorAll('style[data-fr-lazy-doc-css]')).find(
        (node) => node.getAttribute('data-fr-lazy-doc-css') === key && node.textContent === documentCss,
      )
      : undefined;
    if (existing) return;
  }
  const style = document.createElement('style');
  style.setAttribute('data-fr-lazy-doc-css', key);
  style.textContent = documentCss;
  (host as ParentNode).append(style);
}

function appendLazyCssToShadow(shadow: ShadowRoot, key: string, rawCss: string, skipFallbackKeys?: ReadonlySet<string>): void {
  const normalizedCss = rawCss.replaceAll(':root', ':host');
  const split = splitLazyShadowCss(normalizedCss);
  if ('adoptedStyleSheets' in shadow && typeof CSSStyleSheet === 'function' && 'replaceSync' in CSSStyleSheet.prototype) {
    try {
      const globals = globalThis as unknown as LazyCssGlobals;
      const cache = globals.__FLUENTREAD_LAZY_CSS_CACHE__ ??= new Map<string, LazyCssCachedEntry>();
      let parsed = cache.get(key);
      if (!parsed || parsed.raw !== rawCss || parsed.ctor !== CSSStyleSheet || parsed.documentCss === undefined) {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(split.shadowCss);
        parsed = {raw: rawCss, ctor: CSSStyleSheet, sheet, shadowCss: split.shadowCss, documentCss: split.documentCss};
        cache.set(key, parsed);
      }
      if (parsed.documentCss) appendLazyDocumentCss(key, parsed.documentCss);
      if (parsed.sheet && !shadow.adoptedStyleSheets.includes(parsed.sheet)) {
        shadow.adoptedStyleSheets = [...shadow.adoptedStyleSheets, parsed.sheet];
      }
      return;
    } catch {
      // 降级为追加 <style> 元素。
    }
  }
  if (split.documentCss) appendLazyDocumentCss(key, split.documentCss);
  if (skipFallbackKeys?.has(key)) return;
  if (!split.shadowCss) return;
  const style = document.createElement('style');
  style.setAttribute('data-fr-lazy-css', key);
  style.textContent = split.shadowCss;
  (shadow as ParentNode).append(style);
}

/** 订阅后续异步分块注册进 `__FLUENTREAD_LAZY_CSS__` 的样式并热追加到活跃 ShadowRoot（卸载时退订）。 */
function subscribeLazyShadowCss(shadow: ShadowRoot | undefined, initialKeys: ReadonlySet<string>): () => void {
  if (!shadow) return () => {};
  const globals = globalThis as unknown as LazyCssGlobals;
  const map = getOrCreateLazyCssMap();
  const appliedKeys = new Set<string>();
  const apply = (key: string, rawCss: string, allowFallbackForInitial: boolean) => {
    if (!rawCss || appliedKeys.has(key)) return;
    appliedKeys.add(key);
    appendLazyCssToShadow(shadow, key, rawCss, allowFallbackForInitial ? undefined : initialKeys);
  };
  for (const [key, rawCss] of map) {
    apply(key, rawCss, false);
  }
  const listener: LazyCssListener = (key, rawCss) => apply(key, rawCss, true);
  const listeners = globals.__FLUENTREAD_LAZY_CSS_LISTENERS__ ??= new Set<LazyCssListener>();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function attachSharedTokensSheet(shadow: ShadowRoot | undefined): void {
  if (!shadow || !layeredShadowTokensCss) return;
  if ('adoptedStyleSheets' in shadow) {
    try {
      if (
        !sharedTokensSheet
        || sharedTokensSheetCtor !== CSSStyleSheet
        || sharedTokensSheetCss !== layeredShadowTokensCss
      ) {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(layeredShadowTokensCss);
        sharedTokensSheet = sheet;
        sharedTokensSheetCtor = CSSStyleSheet;
        sharedTokensSheetCss = layeredShadowTokensCss;
      }
      shadow.adoptedStyleSheets = [sharedTokensSheet, ...shadow.adoptedStyleSheets];
      return;
    } catch {
      sharedTokensSheet = null;
      sharedTokensSheetCtor = null;
      sharedTokensSheetCss = '';
    }
  }
  const style = document.createElement('style');
  style.textContent = layeredShadowTokensCss;
  (shadow as ParentNode).append(style);
}

interface HostZoomEntry {
  readonly host: HTMLElement;
  readonly style: CSSStyleDeclaration;
  appliedZoom: string;
}

interface DocumentZoomObserver {
  readonly view: Window;
  readonly viewport: VisualViewport | null | undefined;
  readonly entries: Set<HostZoomEntry>;
  readonly syncAll: () => void;
  readonly observer: MutationObserver | undefined;
}

const zoomObserversByDocument = new WeakMap<Document, DocumentZoomObserver>();

function applyHostZoom(entry: HostZoomEntry, view: Window): void {
  const rootZoom = getRootCssZoom(entry.host, view);
  const nextZoom = rootZoom === 1 ? '' : String(1 / rootZoom);
  if (nextZoom === entry.appliedZoom) return;
  entry.appliedZoom = nextZoom;
  if (nextZoom) {
    entry.style.setProperty('--fr-host-zoom', nextZoom, 'important');
    entry.style.setProperty('zoom', nextZoom, 'important');
  } else {
    entry.style.removeProperty('--fr-host-zoom');
    entry.style.removeProperty('zoom');
  }
}

function getOrCreateDocumentZoomObserver(doc: Document, view: Window): DocumentZoomObserver {
  const existing = zoomObserversByDocument.get(doc);
  if (existing && existing.view === view) return existing;
  const entries = new Set<HostZoomEntry>();
  const syncAll = () => {
    for (const item of entries) applyHostZoom(item, view);
  };
  const viewport = view.visualViewport;
  view.addEventListener('resize', syncAll);
  viewport?.addEventListener('resize', syncAll);
  const root = view.document?.documentElement;
  const ObserverCtor = (view as unknown as {MutationObserver?: typeof MutationObserver}).MutationObserver;
  const observer = root && ObserverCtor ? new ObserverCtor(syncAll) : undefined;
  observer?.observe(root!, {attributes: true, attributeFilter: ['style', 'class']});
  const record: DocumentZoomObserver = {view, viewport, entries, syncAll, observer};
  zoomObserversByDocument.set(doc, record);
  return record;
}

/** 同步反缩放补偿宿主页根元素（html）的 CSS zoom；同文档多宿主共享单一观察器并在末个宿主卸载时清理。 */
function observeShadowHostRootZoom(host: HTMLElement | undefined): () => void {
  const style = host?.style;
  if (typeof style?.setProperty !== 'function' || typeof style.removeProperty !== 'function') {
    return () => {};
  }
  const doc = host!.ownerDocument ?? globalThis.document;
  const view = doc?.defaultView ?? globalThis.window;
  if (!doc || !view) return () => {};

  const entry: HostZoomEntry = {host: host!, style, appliedZoom: ''};
  const record = getOrCreateDocumentZoomObserver(doc, view);
  record.entries.add(entry);
  applyHostZoom(entry, view);

  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    record.entries.delete(entry);
    if (entry.appliedZoom) {
      entry.appliedZoom = '';
      style.removeProperty('--fr-host-zoom');
      style.removeProperty('zoom');
    }
    if (record.entries.size === 0) {
      record.view.removeEventListener('resize', record.syncAll);
      record.viewport?.removeEventListener('resize', record.syncAll);
      record.observer?.disconnect();
      if (zoomObserversByDocument.get(doc) === record) zoomObserversByDocument.delete(doc);
    }
  };
}

/**
 * 把 Vue 组件挂载到隔离的 Shadow DOM。
 *
 * 步骤 1：WXT 负责 host 的生命周期和内容脚本失效清理。
 * 步骤 2：这里统一 Vue 的 mount/unmount，避免每个 feature 重复维护 glue。
 * 步骤 3：显式的 host 基础样式阻断宿主页的继承和裁剪影响。
 */
export async function createVueShadowUi(
  ctx: ContentScriptContext,
  options: VueShadowUiOptions,
): Promise<ShadowRootContentScriptUi<VueShadowMount>> {
  if (ctx.isInvalid) throw new DOMException('扩展上下文已失效', 'AbortError');
  let currentMount: VueShadowMount | undefined;
  let initialMount: VueShadowMount | null | undefined;
  let shadowHost: HTMLElement | undefined;
  let stopZoomSync: (() => void) | undefined;
  let stopLazyCss: (() => void) | undefined;
  const stopHostZoomSync = () => {
    stopZoomSync?.();
    stopZoomSync = undefined;
  };
  const stopLazyCssSync = () => {
    stopLazyCss?.();
    stopLazyCss = undefined;
  };
  const initialLazyKeys = new Set<string>(getOrCreateLazyCssMap().keys());
  const useConstructableTokens = typeof CSSStyleSheet === 'function' && 'replaceSync' in CSSStyleSheet.prototype;
  const zIndex = options.zIndex ?? 2_147_483_647;
  const foundationCss = buildShadowFoundationCss(options.viewport, options.hostPosition, zIndex)
    + (useConstructableTokens ? '' : layeredShadowTokensCss);
  // `viewport` 是 userscript 对 WXT Shadow UI 契约的扩展字段；扩展构建使用 WXT
  // 类型，userscript alias 使用本地兼容实现，因此在边界处保留运行时字段并收窄类型。
  const shadowUiOptions = {
    name: options.name,
    position: 'overlay',
    // Turbo 等软导航会在路由事件后替换整个 body；独立浮层放在 html 下，
    // 保留同一 Vue 实例和交互状态，清理仍由 WXT 与 feature 生命周期负责。
    anchor: 'html',
    alignment: 'top-left',
    zIndex,
    mode: options.mode ?? 'open',
    viewport: options.viewport,
    scopeRoot: options.scopeRoot ?? options.viewport,
    cssScope: options.cssScope,
    inheritStyles: false,
    isolateEvents: ['keydown', 'keyup', 'keypress'],
    css: options.css ? foundationCss + options.css : foundationCss,
    onMount(container) {
      const props = typeof options.props === 'function' ? options.props(container) : options.props ?? {};
      const app = createApp(options.component, props);
      const mounted: VueShadowMount = {app, instance: undefined};
      const previousChildren = new Set(container.childNodes ?? []);
      currentMount = mounted;
      if (initialMount === undefined) initialMount = mounted;
      stopHostZoomSync();
      stopZoomSync = observeShadowHostRootZoom(shadowHost);
      try {
        if (options.configureApp) options.configureApp(app, container);
        else defaultConfigureApp?.(app, container);
        if (ctx.isInvalid) throw new DOMException('扩展上下文已失效', 'AbortError');
        // 配置 hook 同步重装时，旧 app 不能再覆盖新 owner 的容器。
        if (currentMount === mounted) mounted.instance = app.mount(container);
        return mounted;
      } catch (error) {
        try { app.unmount(); } catch { /* 保留配置或 render 的原始错误。 */ }
        if (currentMount === mounted) {
          stopHostZoomSync();
          currentMount = undefined;
          for (const child of Array.from(container.childNodes ?? [])) {
            if (!previousChildren.has(child)) {
              try { child.parentNode?.removeChild(child); } catch { /* 继续释放其他节点并保留构建错误。 */ }
            }
          }
        }
        throw error;
      }
    },
    onRemove(mounted) {
      if (currentMount === mounted) {
        stopHostZoomSync();
        stopLazyCssSync();
        currentMount = undefined;
      }
      try { mounted?.app.unmount(); }
      catch (error) {
        // WXT 在此 hook 返回后才移除宿主和自己的样式；不能让 Vue 清理异常截断它。
        console.error('[FluentRead] Vue UI 卸载失败', error);
      }
    },
  } as Parameters<typeof createShadowRootUi<VueShadowMount>>[1] & {
    viewport?: boolean;
    scopeRoot?: boolean;
    cssScope?: 'page' | 'options';
  };
  const ui = await createShadowRootUi<VueShadowMount>(ctx, shadowUiOptions);
  // WXT 创建 Shadow UI 会等待样式资源；期间失效的旧脚本不能重新挂载 Vue。
  if (ctx.isInvalid) {
    ui.remove();
    throw new DOMException('扩展上下文已失效', 'AbortError');
  }
  try {
    if (useConstructableTokens) attachSharedTokensSheet(ui.shadow);
    stopLazyCss = subscribeLazyShadowCss(ui.shadow, initialLazyKeys);
    shadowHost = ui.shadowHost;
    ui.shadowHost.id = options.hostId;
    ui.shadowHost.setAttribute('data-fluent-read-ui', options.name);
    if (options.viewport) ui.shadowHost.setAttribute('data-fluent-read-viewport-ui', 'true');
    ui.mount();
    // WXT 在 onMount 返回后才记录 mounted；Vue 同步挂载时失效需要再清理一次已返回的 app。
    if (ctx.isInvalid) throw new DOMException('扩展上下文已失效', 'AbortError');
  } catch (error) {
    // mount 端口可能在 app 已返回后抛错；新一代已接管时只保留新 UI。
    if (ctx.isInvalid || !ui.mounted || ui.mounted === initialMount) {
      stopHostZoomSync();
      stopLazyCssSync();
      try { ui.remove(); } catch { /* 清理失败不能覆盖构建错误。 */ }
    }
    throw error;
  } finally {
    initialMount = null;
  }
  return ui;
}
