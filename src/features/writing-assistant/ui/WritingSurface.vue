<!--
 * @file src/features/writing-assistant/ui/WritingSurface.vue
 * 文件职责：在隔离层中为一等写作网站注入轻量单按钮入口，并承接全网页快捷键按需呼出的写作会话。
 * 主要内容：每个编辑区仅注入一枚轻量触发按钮（聊天类紧凑站点自动切换为纯图标，GitHub 自动匹配 Primer 圆角与 32px 高度融入原生按钮行，展开态与深浅色焦点环清晰区分并遵循减少动态效果），注册面板控制器以支持再次点击入口或重复快捷键临时收起且在生成中不中断后台流式请求（通用网页在生成中及后台完稿待查看期间延后释放按需宿主，主动关闭/离开页面/切路由时才停止生成并卸载）；支持根据宿主背景亮度与系统主题响应式同步深浅色，分离 DOM 读写阶段且每轮仅查询一次锚点，在 document.body 上节流监听 childList 与结构可见性/可用性属性（含 disabled/aria-disabled）并在非一等站点收起时暂停观察；同时监听 DOMContentLoaded、load、pageshow 与 GitHub Turbo 渲染事件并配备有界首屏水合补扫，确保页面刷新与 SPA 切换后入口第一时间出现；当用户选中局部文本时将草稿限定为选区并将完整正文纳入上下文，通过 hasRichMediaContent 与 applyWritingDraftAsync 支持异步托管富文本粘贴与安全回退，关闭或写入时恢复焦点与选区。
 * 模块边界：只拥有网页 DOM、编辑器快照与入口生命周期；配置持久化交由共享 store，不执行模型请求或自动发送操作。
 -->
<template>
  <WritingPanel
    v-if="panelMounted"
    ref="panel"
    :active="opened"
    :anchor="anchor"
    :initial-draft="draft"
    :initial-context="context"
    :initial-intent="intent"
    :session-key="sessionKey"
    :plain-text-output="plainTextOutput"
    :site="activeSite"
    :has-selection="hasSelection"
    :rich-media-protected="richMediaProtected"
    :truncated="truncated"
    :dark="panelDark"
    :can-hide-on-site="canHideOnSite"
    :external-error="surfaceError"
    :apply-draft="snapshot ? fillDraft : undefined"
    @close="close(true, true)"
    @busy-change="onPanelBusyChange"
    @hide-on-site="hideOnSite"
  />
</template>
<script setup lang="ts">
import {computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch} from 'vue';
import browser from 'webextension-polyfill';
import {config as initialConfig, subscribeConfig, requestConfigPatch} from '@/src/services/config/store';
import {getSiteBaseDomain, isExtensionDisabledOnSite} from '@/src/core/site-rules/domain';
import {useUiI18n} from '@/src/ui/i18n';
import {isWritingEligibleUrl, isWritingPage, type WritingIntent, type WritingSiteId} from '@/src/core/config/writing';
import {
  applyWritingDraftAsync,
  captureEditor,
  collectReplyContext,
  deepActiveElement,
  editorText,
  findReplyActionAnchor,
  findReplyEditors,
  hasRichMediaContent,
  isCompactEntrySite,
  isPlainTextWritingSite,
  isWritingEditor,
  resolveInitialWritingIntent,
  resolveWritingSite,
  restoreEditorSelection,
  writingSite,
  type EditorSnapshot,
  type WritingApplyMode,
} from '../editors';
import {placeWritingEntry, prepareWritingEntryHost} from '../entryPlacement';
import {isWritingDismissedForVisit, writingEntrySaveFailure} from '../entrySession';
import {notifyGenericWritingClosed, registerWritingOpenHandler, registerWritingPanelController} from '../shortcutRuntime';

const WritingPanel = defineAsyncComponent(() => import('./WritingPanel.vue').then(mod => mod.default));
type WritingPanelExposed = {stop?: () => void; openHeaderMenu?: () => void; $el?: Node};

const SCAN_THROTTLE_MS = 180;
const REHYDRATE_DELAYS_MS = [250, 750, 1800] as const;
const ENTRY_STYLE = [
  ':host{color-scheme:light}',
  ':host([data-theme=dark]){color-scheme:dark}',
  'button{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:30px;box-sizing:border-box;padding:0 11px;border:1px solid #d5dce6;border-radius:999px;background:#ffffff;color:#28323f;font:500 12px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;cursor:pointer;white-space:nowrap;margin:0;transition:background-color .14s ease,border-color .14s ease,color .14s ease,box-shadow .14s ease}',
  'img{width:16px;height:16px;border-radius:4px;object-fit:contain;flex-shrink:0;opacity:.68;filter:grayscale(.88);transition:opacity .14s cubic-bezier(.23,1,.32,1),filter .14s cubic-bezier(.23,1,.32,1)}',
  'button:hover img,button:focus-visible img,button[aria-expanded="true"] img{opacity:.94;filter:grayscale(.28)}',
  'button:hover,button[aria-expanded="true"]{background:#fdf0f4;border-color:#d93867;color:#c42d5a}',
  'button:focus-visible{outline:2px solid #d93867;outline-offset:2px}',
  ':host([data-site="github"]) button{height:32px;padding:0 12px;border-radius:6px;border-color:#d0d7de;background:#f6f8fa;color:#24292f;font-size:13px;box-shadow:0 1px 0 rgba(31,35,40,.04)}',
  ':host([data-site="github"]) button:hover,:host([data-site="github"]) button[aria-expanded="true"]{background:#fdf2f6;border-color:#d93867;color:#b82452;box-shadow:none}',
  ':host([data-compact="true"]) button{width:30px;height:30px;padding:0;gap:0}',
  ':host([data-compact="true"]) span{display:none}',
  ':host([data-theme=dark]) button{background:#272a34;border-color:#3f4454;color:#eef1f7}',
  ':host([data-theme=dark]) button:hover,:host([data-theme=dark]) button[aria-expanded="true"]{background:#3a232e;border-color:#f67da2;color:#ffffff}',
  ':host([data-theme=dark][data-site="github"]) button{background:#212830;border-color:#3d444d;color:#f0f6fc;box-shadow:none}',
  ':host([data-theme=dark][data-site="github"]) button:hover,:host([data-theme=dark][data-site="github"]) button[aria-expanded="true"]{background:#36202a;border-color:#f67da2;color:#ffffff}',
  ':host([data-theme=dark]) button:focus-visible{outline-color:#f67da2}',
  '@media (prefers-reduced-motion:reduce){button,img{transition:none}}',
  '@media (forced-colors:active){img{opacity:1;filter:none}}',
].join('');

let sharedEntrySheet: CSSStyleSheet | null = null;
let sharedEntrySheetCtor: typeof CSSStyleSheet | null = null;

function attachSharedEntryStyles(root: ShadowRoot): void {
  if (typeof CSSStyleSheet === 'function' && 'replaceSync' in CSSStyleSheet.prototype && 'adoptedStyleSheets' in root) {
    try {
      if (!sharedEntrySheet || sharedEntrySheetCtor !== CSSStyleSheet) {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(ENTRY_STYLE);
        sharedEntrySheet = sheet;
        sharedEntrySheetCtor = CSSStyleSheet;
      }
      root.adoptedStyleSheets = [...root.adoptedStyleSheets, sharedEntrySheet];
      return;
    } catch {
      sharedEntrySheet = null;
      sharedEntrySheetCtor = null;
    }
  }
  const style = document.createElement('style');
  style.textContent = ENTRY_STYLE;
  root.append(style);
}

const config = shallowRef(initialConfig);
const {t, language: uiLanguage, bundleRevision} = useUiI18n();
const unsubscribeConfig = subscribeConfig(value => { config.value = value; });
onBeforeUnmount(unsubscribeConfig);

const systemDark = ref(false);
let themeMedia: MediaQueryList | undefined;
function onSystemThemeChange(event: MediaQueryListEvent) {
  systemDark.value = event.matches;
}

const iconUrl = browser.runtime.getURL('/icon/128.png');
const opened = ref(false);
const panelMounted = ref(false);
const draft = ref('');
const context = ref('');
const intent = ref<WritingIntent>('reply');
const truncated = ref(false);
const sessionKey = ref(0);
const saving = ref(false);
const panelBusy = ref(false);
const surfaceError = ref('');
const panel = shallowRef<WritingPanelExposed>();
const anchor = shallowRef<HTMLElement>();
const snapshot = shallowRef<EditorSnapshot>();
let genericKeepAlive = false;
let pendingOpenMenu = false;

// 编辑区含链接/媒体/表格等富媒体节点时，保护原内容并默认仅提供安全追加模式。
const richMediaProtected = computed(() => Boolean(snapshot.value && hasRichMediaContent(snapshot.value.element)));
const plainTextOutput = computed(() => isPlainTextWritingSite(snapshot.value?.site));
const activeSite = computed<WritingSiteId | undefined>(() => snapshot.value?.site ?? undefined);
const hasSelection = computed(() => Boolean(snapshot.value?.selectedText?.trim()));
const canHideOnSite = computed(() => Boolean(getSiteBaseDomain(location.href)));

type Entry = {host: HTMLElement; button: HTMLButtonElement; action: HTMLElement; abort: AbortController};
const entries = new Map<HTMLElement, Entry>();
const abort = new AbortController();
let bodyObserver: MutationObserver | undefined;
let docObserver: MutationObserver | undefined;
let observedBody: HTMLElement | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let rehydrateTimer: ReturnType<typeof setTimeout> | undefined;
let rehydrateAttempt = 0;
let currentUrl = location.href;
let disposed = false;

function parseRgbLuminance(color: string | undefined): number | null {
  if (!color || color === 'transparent') return null;
  const match = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/i.exec(color.trim());
  if (!match) return null;
  const alpha = match[4] !== undefined ? Number(match[4]) : 1;
  if (Number.isNaN(alpha) || alpha <= 0.15) return null;
  const r = Number(match[1]);
  const g = Number(match[2]);
  const b = Number(match[3]);
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

let hostDarkCache = new WeakMap<HTMLElement, boolean | null>();

function isHostElementDark(element: HTMLElement | null): boolean | null {
  if (!element) return null;
  if (hostDarkCache.has(element)) return hostDarkCache.get(element)!;
  let node: HTMLElement | null = element;
  let result: boolean | null = null;
  for (let depth = 0; node && depth < 6; depth++) {
    const bg = getComputedStyle(node)?.backgroundColor;
    const luminance = parseRgbLuminance(bg);
    if (luminance !== null) {
      result = luminance < 0.45;
      break;
    }
    node = node.parentElement;
  }
  hostDarkCache.set(element, result);
  return result;
}

function resolveElementDark(element: HTMLElement | null): boolean {
  if (config.value.theme === 'dark') return true;
  if (config.value.theme === 'light') return false;
  return isHostElementDark(element) ?? systemDark.value;
}

const panelDark = computed(() => {
  // 显式追踪响应式主题依赖，确保配置与系统深浅色切换时重新计算。
  const _theme = config.value.theme;
  const _sys = systemDark.value;
  void _theme;
  void _sys;
  return resolveElementDark(snapshot.value?.element ?? document.body);
});

const pageAllowed = () => config.value.on
  && config.value.writing.enabled
  && isWritingEligibleUrl(location.href)
  && !isExtensionDisabledOnSite(location.href, [...config.value.disabledExtensionDomains, ...config.value.writing.disabledDomains]);
const allowed = () => !isWritingDismissedForVisit() && pageAllowed() && isWritingPage(location.href);

function disconnectObservers() {
  bodyObserver?.disconnect();
  docObserver?.disconnect();
  observedBody = null;
}

function syncObservers() {
  const shouldObserve = !disposed && pageAllowed() && (allowed() || opened.value);
  if (!shouldObserve) {
    disconnectObservers();
    return;
  }
  if (document.body && observedBody !== document.body) {
    bodyObserver!.disconnect();
    observedBody = document.body;
    bodyObserver!.observe(observedBody, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['hidden', 'inert', 'aria-hidden', 'disabled', 'aria-disabled'],
    });
  }
  docObserver!.disconnect();
  docObserver!.observe(document.documentElement, {childList: true});
}

function onPanelBusyChange(value: boolean) {
  panelBusy.value = value;
}

function close(restoreFocus = true, stopGeneration = false) {
  const wasOpened = opened.value;
  const hadBackgroundSession = panelBusy.value || genericKeepAlive;
  pendingOpenMenu = false;
  opened.value = false;
  surfaceError.value = '';
  if (stopGeneration) {
    panel.value?.stop?.();
    panelBusy.value = false;
    genericKeepAlive = false;
  } else if (wasOpened && !isWritingPage(location.href) && panelBusy.value) {
    genericKeepAlive = true;
  }
  syncObservers();
  if (wasOpened && restoreFocus && snapshot.value?.element.isConnected) {
    restoreEditorSelection(snapshot.value);
  }
  if ((wasOpened || (stopGeneration && hadBackgroundSession)) && !isWritingPage(location.href) && !panelBusy.value && !genericKeepAlive) {
    notifyGenericWritingClosed(location.href);
  }
}

function clearEntries() {
  for (const entry of entries.values()) {
    entry.abort.abort();
    entry.host.remove();
  }
  entries.clear();
}

function ownUi(node: Node): boolean {
  const element = node.nodeType === 1 ? node as Element : node.parentElement;
  return Boolean(element?.closest('[data-fluent-read-ui]'));
}

function visible(element: HTMLElement): boolean {
  if (!element.isConnected || !element.getClientRects().length || element.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
  const style = getComputedStyle(element);
  return style.visibility !== 'hidden' && style.visibility !== 'collapse' && style.display !== 'none';
}

async function hideOnSite() {
  if (saving.value) return;
  const domain = getSiteBaseDomain(location.href);
  if (!domain) {
    writingEntrySaveFailure.value = true;
    surfaceError.value = t('inputWriting.input.errorGeneric');
    return;
  }
  saving.value = true;
  surfaceError.value = '';
  try {
    await requestConfigPatch(
      {writing: {...config.value.writing, disabledDomains: [...new Set([...config.value.writing.disabledDomains, domain])]}},
      message => browser.runtime.sendMessage(message),
    );
    writingEntrySaveFailure.value = false;
    close(false, true);
  } catch {
    writingEntrySaveFailure.value = true;
    if (!disposed) surfaceError.value = t('inputWriting.input.errorGeneric');
  } finally {
    saving.value = false;
    scan();
  }
}

function clearRehydrate() {
  clearTimeout(rehydrateTimer);
  rehydrateTimer = undefined;
}

function scheduleRehydrate() {
  if (disposed || rehydrateTimer !== undefined || rehydrateAttempt >= REHYDRATE_DELAYS_MS.length) return;
  const delay = REHYDRATE_DELAYS_MS[rehydrateAttempt++];
  rehydrateTimer = setTimeout(() => {
    rehydrateTimer = undefined;
    scan();
  }, delay);
}

function scan() {
  clearTimeout(timer);
  timer = undefined;
  if (disposed) return;
  hostDarkCache = new WeakMap();

  if (currentUrl !== location.href) {
    currentUrl = location.href;
    clearRehydrate();
    rehydrateAttempt = 0;
    close(false, true);
    snapshot.value = undefined;
    sessionKey.value++;
  }
  if (!pageAllowed()) {
    clearRehydrate();
    close(false, true);
    snapshot.value = undefined;
    if (!saving.value) clearEntries();
    syncObservers();
    return;
  }
  if (!allowed()) {
    clearRehydrate();
    clearEntries();
    if (opened.value && (!snapshot.value?.element.isConnected || !isWritingEditor(snapshot.value.element, snapshot.value.site) || !visible(snapshot.value.element))) {
      close(false, true);
    }
    syncObservers();
    return;
  }

  // Phase 1 (DOM Read): 每轮仅查询一次锚点、按共享操作按钮去重（优先当前聚焦编辑框）并集中采样尺寸与背景亮度。
  const site = writingSite(location.href)!;
  const compact = isCompactEntrySite(site);
  const candidates = findReplyEditors(document, site, location.href);
  const activeEl = deepActiveElement(document);
  const matchedByAction = new Map<HTMLElement, {editor: HTMLElement; action: HTMLElement; dark: boolean}>();

  for (const editor of candidates) {
    if (!visible(editor)) continue;
    const rect = editor.getBoundingClientRect();
    if (rect.width < 120 || rect.height < 20) continue;
    const action = findReplyActionAnchor(editor, site);
    if (!action) continue;
    const existing = matchedByAction.get(action);
    if (!existing || (activeEl && editor.contains(activeEl))) {
      matchedByAction.set(action, {editor, action, dark: resolveElementDark(editor)});
    }
  }
  const matched = [...matchedByAction.values()];
  const matchedSet = new Set(matched.map(item => item.editor));

  const staleEditors: HTMLElement[] = [];
  for (const [editor, entry] of entries) {
    if (!matchedSet.has(editor) || !entry.host.isConnected) staleEditors.push(editor);
  }
  const activeEditorInvalid = opened.value && (
    !snapshot.value?.element.isConnected
    || !isWritingEditor(snapshot.value.element, snapshot.value.site)
    || !visible(snapshot.value.element)
    || (!matchedSet.has(snapshot.value.element) && anchor.value !== snapshot.value.element)
  );

  // Phase 2 (DOM Write): 集中清理失效入口并挂载/更新有效入口。
  for (const editor of staleEditors) {
    const entry = entries.get(editor)!;
    entry.abort.abort();
    entry.host.remove();
    entries.delete(editor);
  }
  if (activeEditorInvalid) close(false, true);

  const label = t('inputWriting.writing.panelTitle');
  for (const {editor, action, dark: entryDark} of matched) {
    let entry = entries.get(editor);
    if (!entry) {
      const host = document.createElement('span');
      host.setAttribute('data-fluent-read-ui', 'writing-entry');
      prepareWritingEntryHost(host);
      const root = host.attachShadow({mode: 'open'});
      const entryAbort = new AbortController();
      attachSharedEntryStyles(root);

      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('data-writing-entry-trigger', '');
      const icon = document.createElement('img');
      icon.alt = '';
      icon.src = iconUrl;
      button.append(icon, document.createElement('span'));
      // 阻止 mousedown 默认失焦，避免点击入口时清空 contenteditable 的当前选区。
      button.addEventListener('mousedown', event => {
        event.preventDefault();
      }, {signal: entryAbort.signal});
      button.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        open(editor, false);
      }, {signal: entryAbort.signal});
      button.addEventListener('contextmenu', event => {
        event.preventDefault();
        event.stopPropagation();
        open(editor, false, true);
      }, {signal: entryAbort.signal});

      root.append(button);
      entry = {host, button, action, abort: entryAbort};
      entries.set(editor, entry);
    }

    entry.action = action;
    placeWritingEntry(entry.action, entry.host, site as Exclude<typeof site, 'generic'>);
    entry.host.dataset.site = site;
    entry.host.dataset.theme = entryDark ? 'dark' : 'light';
    if (compact) entry.host.dataset.compact = 'true';
    else delete entry.host.dataset.compact;

    const textNode = entry.button.querySelector('span')!;
    if (textNode.textContent !== label) textNode.textContent = label;
    entry.button.setAttribute('aria-label', label);
    entry.button.title = label;
    entry.button.setAttribute('aria-haspopup', 'dialog');
    entry.button.setAttribute('aria-expanded', String(opened.value && snapshot.value?.element === editor));
  }

  if (entries.size > 0) {
    clearRehydrate();
    rehydrateAttempt = 0;
  } else {
    scheduleRehydrate();
  }

  syncObservers();
}

function schedule() {
  if (!disposed && timer === undefined) timer = setTimeout(scan, SCAN_THROTTLE_MS);
}

function open(element: HTMLElement, fromShortcut = false, openMenuOnShow = false) {
  // 同一编辑框再次点击入口或重复按快捷键时直接收起，减少额外关闭动作。
  if (!openMenuOnShow && opened.value && snapshot.value?.element === element) {
    close(true);
    return;
  }

  const entry = entries.get(element);
  const site = fromShortcut ? resolveWritingSite(location.href) : writingSite(location.href);
  if (fromShortcut) {
    if (!pageAllowed() || !isWritingEditor(element, site) || !visible(element)) return;
    anchor.value = entry?.host.isConnected && visible(entry.action) ? entry.host : element;
  } else {
    if (!allowed() || !isWritingEditor(element, site) || !visible(element) || !entry?.host.isConnected || !visible(entry.action)) return;
    anchor.value = entry.host;
  }

  const next = captureEditor(element, location.href, site);
  const fullText = editorText(element);
  const selectedText = (next.selectedText || '').trim();
  const prevSelected = (snapshot.value?.selectedText || '').trim();
  const isTruncated = Boolean(next.truncated) || fullText.length > 12000;
  if (
    snapshot.value?.element !== element
    || snapshot.value.signature !== next.signature
    || snapshot.value.url !== next.url
    || prevSelected !== selectedText
  ) {
    snapshot.value = next;
    const pageContext = collectReplyContext(document, site, element, location.href);
    if (selectedText) {
      draft.value = selectedText.slice(0, 12000);
      const fullDraft = fullText.slice(0, 12000).trim();
      context.value = fullDraft && fullDraft !== selectedText
        ? (pageContext ? `${fullDraft}\n\n${pageContext}` : fullDraft).slice(0, 12000)
        : pageContext;
    } else {
      draft.value = fullText.slice(0, 12000);
      context.value = pageContext;
    }
    truncated.value = isTruncated;
    intent.value = resolveInitialWritingIntent(next.site, next.url, draft.value, context.value);
    sessionKey.value++;
  } else {
    snapshot.value = {
      ...snapshot.value,
      selectionStart: next.selectionStart,
      selectionEnd: next.selectionEnd,
      selectedText: next.selectedText,
      truncated: isTruncated,
    };
    truncated.value = isTruncated;
  }

  if (writingEntrySaveFailure.value) {
    surfaceError.value = t('inputWriting.input.errorGeneric');
    writingEntrySaveFailure.value = false;
  }
  genericKeepAlive = false;
  panelMounted.value = true;
  opened.value = true;
  pendingOpenMenu = openMenuOnShow;
  syncObservers();
  if (openMenuOnShow && panel.value) {
    void nextTick(() => {
      if (pendingOpenMenu && opened.value && panel.value) {
        pendingOpenMenu = false;
        panel.value.openHeaderMenu?.();
      }
    });
  }
}

watch(panel, instance => {
  if (instance && pendingOpenMenu && opened.value) {
    pendingOpenMenu = false;
    instance.openHeaderMenu?.();
  }
});

async function fillDraft(text: string, mode?: WritingApplyMode): Promise<string | undefined> {
  if (!pageAllowed() || !snapshot.value) return t('inputWriting.writing.globalPaused');
  const target = snapshot.value;
  const failure = await applyWritingDraftAsync(target, text, location.href, mode);
  if (disposed || snapshot.value !== target || !opened.value) return failure;
  if (!failure) {
    snapshot.value = captureEditor(target.element, location.href, target.site);
    close(true);
  }
  return failure;
}

watch(
  () => [
    config.value.on,
    config.value.writing.enabled,
    config.value.writing.disabledDomains,
    config.value.disabledExtensionDomains,
    config.value.theme,
    uiLanguage.value,
    bundleRevision.value,
    systemDark.value,
  ] as const,
  scan,
);

watch(opened, () => {
  for (const [editor, entry] of entries) {
    entry.button.setAttribute('aria-expanded', String(opened.value && snapshot.value?.element === editor));
  }
  syncObservers();
});

onMounted(() => {
  themeMedia = window.matchMedia?.('(prefers-color-scheme: dark)');
  systemDark.value = Boolean(themeMedia?.matches);
  themeMedia?.addEventListener?.('change', onSystemThemeChange);

  bodyObserver = new MutationObserver(records => {
    const entryRemoved = records.some(record => record.type === 'childList' && record.removedNodes.length > 0)
      && [...entries.values()].some(entry => !entry.host.isConnected);
    if (
      entryRemoved
      || records.some(record => !ownUi(record.target) && (
        record.type !== 'childList'
        || [...record.addedNodes, ...record.removedNodes].some(node => !ownUi(node))
      ))
    ) {
      schedule();
    }
  });

  docObserver = new MutationObserver(() => {
    if (document.body !== observedBody) {
      syncObservers();
      schedule();
    }
  });

  scan();
  registerWritingOpenHandler(element => open(element, true));
  registerWritingPanelController({isOpen: () => opened.value, isBusy: () => panelBusy.value || genericKeepAlive, close});

  document.addEventListener('focusin', schedule, {signal: abort.signal});
  document.addEventListener('pointerdown', event => {
    const path = event.composedPath();
    const panelRoot = panel.value?.$el;
    if (opened.value && !path.includes(anchor.value!) && (!panelRoot || !path.includes(panelRoot))) {
      close(false);
    }
  }, {capture: true, signal: abort.signal});
  const onNavigationReady = () => {
    rehydrateAttempt = 0;
    clearRehydrate();
    scan();
  };
  document.addEventListener('fluentread-route-change', onNavigationReady, {signal: abort.signal});
  document.addEventListener('DOMContentLoaded', onNavigationReady, {signal: abort.signal});
  document.addEventListener('turbo:load', onNavigationReady, {signal: abort.signal});
  document.addEventListener('turbo:render', schedule, {signal: abort.signal});
  document.addEventListener('turbo:frame-load', schedule, {signal: abort.signal});
  window.addEventListener('load', onNavigationReady, {signal: abort.signal});
  window.addEventListener('pageshow', onNavigationReady, {signal: abort.signal});
  window.addEventListener('resize', schedule, {signal: abort.signal});
  window.visualViewport?.addEventListener('resize', schedule, {signal: abort.signal});
  window.addEventListener('hashchange', onNavigationReady, {signal: abort.signal});
  window.addEventListener('pagehide', () => { close(false, true); }, {signal: abort.signal});
});

onBeforeUnmount(() => {
  disposed = true;
  themeMedia?.removeEventListener?.('change', onSystemThemeChange);
  registerWritingOpenHandler(null);
  registerWritingPanelController(null);
  abort.abort();
  disconnectObservers();
  clearTimeout(timer);
  clearRehydrate();
  clearEntries();
});
</script>
