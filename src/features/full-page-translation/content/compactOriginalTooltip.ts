/**
 * @file src/features/full-page-translation/content/compactOriginalTooltip.ts
 * 文件职责：为双语模式下被原位替换为单译文的按钮、控件和紧凑界面元素提供悬停与键盘聚焦原文提示。
 * 主要内容：在不改动宿主元素任何属性或子节点的前提下，使用委托监听生命周期（含开放 ShadowRoot 引用计数）、按需创建的封闭 Shadow DOM 浮层、Popover / dialog:modal top-layer 挂载、自适应明暗主题与断连节点回收展示原文；空闲或清理时零残留节点、零活跃监听器。 可核对的公开符号包括 registerCompactOriginalTooltip、unregisterCompactOriginalTooltip、hideCompactOriginalTooltip、cleanupCompactOriginalTooltip。
 * 模块边界：仅负责提示浮层的注册、延迟显示、主题适配、视口钳制定位与生命周期清理，不决定翻译模式，也不修改被翻译元素或其文本。
 */
import {normalizeUiLanguage, translate} from '@/src/core/i18n';
import {config} from '@/src/services/config/store';

const HOST_ID = 'fluent-read-original-tooltip-container';
const UI_ATTRIBUTE = 'data-fluent-read-ui';
const OWNED_ATTRIBUTE = 'data-fr-translation-owned';
const THEME_ATTRIBUTE = 'data-fr-theme';
const ORIGINAL_LABEL_KEY = 'paragraphCopy.settings.content.original';
const HOVER_DELAY_MS = 260;
const FOCUS_DELAY_MS = 120;
const TOOLTIP_GAP_PX = 8;
const VIEWPORT_MARGIN_PX = 8;
const IGNORED_TAGS = new Set(['option', 'optgroup']);
const INTERACTIVE_CONTROL_TAGS = new Set(['a', 'button', 'summary', 'label']);
const INTERACTIVE_CONTROL_ROLES = new Set([
  'button',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'link',
  'switch',
  'option',
  'treeitem',
  'checkbox',
  'radio',
]);
const ROOT_STOP_TAGS = new Set(['body', 'html']);
const MAX_INTERACTIVE_DESCENDANT_DEPTH = 4;
const ELEMENT_NODE = 1;
const DOCUMENT_FRAGMENT_NODE = 11;
const PASSIVE_OPTION: AddEventListenerOptions = {passive: true};
const CAPTURE_PASSIVE_OPTION: AddEventListenerOptions = {capture: true, passive: true};
const RGB_COLOR_RE = /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i;

const TOOLTIP_STYLES = [
  ':host{all:initial;position:fixed;inset:auto;display:block;overflow:visible;z-index:2147483647;pointer-events:none;width:max-content;max-width:min(320px,calc(100vw - 16px));margin:0;padding:0;border:0;background:transparent;contain:layout style}',
  '.fr-original-tooltip{box-sizing:border-box;display:flex;align-items:baseline;gap:6px;max-width:100%;padding:5px 9px;border:1px solid rgba(31,35,40,.14);border-radius:6px;background:rgba(255,255,255,.97);box-shadow:0 4px 14px rgba(31,35,40,.14),0 1px 2px rgba(31,35,40,.06);color:#1f2328;font:12px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;overflow-wrap:anywhere;white-space:pre-wrap;letter-spacing:0}',
  '.fr-original-tooltip-label{flex:0 0 auto;color:#656d76;font-size:11px;font-weight:500}',
  '.fr-original-tooltip-text{min-width:0;color:inherit;overflow-wrap:anywhere;white-space:pre-wrap}',
  '.fr-original-tooltip[data-fr-theme="dark"]{border-color:rgba(205,217,229,.18);background:rgba(34,39,46,.97);box-shadow:0 6px 18px rgba(1,4,9,.45),0 1px 2px rgba(1,4,9,.28);color:#e6edf3}',
  '.fr-original-tooltip[data-fr-theme="dark"] .fr-original-tooltip-label{color:#8b949e}',
].join('');

type TooltipTheme = 'dark' | 'light';

interface TooltipUi {
  readonly host: HTMLDivElement;
  readonly tooltip: HTMLDivElement;
  readonly label: HTMLSpanElement;
  readonly text: HTMLSpanElement;
}

const entries = new Map<HTMLElement, () => string | null>();
const shadowRootCounts = new Map<ShadowRoot, number>();
const ownerShadowRoots = new Map<HTMLElement, ShadowRoot>();
const ownerControls = new Map<HTMLElement, Element>();
const controlOwners = new WeakMap<Element, Set<HTMLElement>>();
let ui: TooltipUi | null = null;
let listenerDoc: Document | null = null;
let listenerWin: Window | null = null;
let pendingTimer: ReturnType<typeof setTimeout> | null = null;
let pendingOwner: HTMLElement | null = null;
let activeOwner: HTMLElement | null = null;

function isShadowRoot(node: Node | null | undefined): node is ShadowRoot {
  return Boolean(node && node.nodeType === DOCUMENT_FRAGMENT_NODE && 'host' in node);
}

function getParentNode(node: Node): Node | null {
  // 仅在 ShadowRoot（nodeType === 11）上读取 host，避免把 <a>.host 等字符串属性误当父节点。
  return node.parentElement ?? (isShadowRoot(node) ? node.host : node.parentNode);
}

function getOwnerShadowRoot(owner: HTMLElement): ShadowRoot | null {
  const root = typeof owner.getRootNode === 'function' ? owner.getRootNode() : null;
  return isShadowRoot(root) ? root : null;
}

function isComposedDescendant(container: Element, candidate: Node): boolean {
  let current: Node | null = candidate;
  while (current) {
    if (current === container) {
      return true;
    }
    current = getParentNode(current);
  }
  return false;
}

function indexOwnerControl(owner: HTMLElement): void {
  const prev = ownerControls.get(owner);
  const next = findInteractiveControl(owner);
  if (prev === next) {
    return;
  }
  if (prev) {
    const prevSet = controlOwners.get(prev);
    prevSet?.delete(owner);
    if (prevSet && prevSet.size === 0) controlOwners.delete(prev);
    ownerControls.delete(owner);
  }
  if (next) {
    let nextSet = controlOwners.get(next);
    if (!nextSet) {
      nextSet = new Set();
      controlOwners.set(next, nextSet);
    }
    nextSet.add(owner);
    ownerControls.set(owner, next);
  }
}

function unindexOwnerControl(owner: HTMLElement): void {
  const prev = ownerControls.get(owner);
  if (!prev) return;
  ownerControls.delete(owner);
  const prevSet = controlOwners.get(prev);
  prevSet?.delete(owner);
  if (prevSet && prevSet.size === 0) controlOwners.delete(prev);
}

function isOpenModalDialog(node: Node): node is HTMLDialogElement {
  if (node.nodeType !== ELEMENT_NODE) {
    return false;
  }
  const el = node as HTMLDialogElement;
  if (el.localName.toLowerCase() !== 'dialog' || !el.isConnected || !el.open) {
    return false;
  }
  try {
    return el.matches(':modal');
  } catch {
    return false;
  }
}

function findOpenModalDialog(start: Node): HTMLDialogElement | null {
  let current: Node | null = start;
  while (current) {
    if (isOpenModalDialog(current)) {
      return current;
    }
    current = getParentNode(current);
  }
  return null;
}

function findRegisteredAncestor(start: unknown): HTMLElement | null {
  let current = start as Node | null | undefined;
  while (current) {
    if (entries.has(current as HTMLElement)) {
      return current as HTMLElement;
    }
    current = getParentNode(current);
  }
  return null;
}

function isInteractiveControl(element: Element): boolean {
  if (INTERACTIVE_CONTROL_TAGS.has(element.localName.toLowerCase())) {
    return true;
  }
  const role = element.getAttribute('role')?.trim().toLowerCase();
  return Boolean(role && INTERACTIVE_CONTROL_ROLES.has(role));
}

function findInteractiveControl(start: unknown): Element | null {
  let current = start as Node | null | undefined;
  for (let depth = 0; current && depth <= MAX_INTERACTIVE_DESCENDANT_DEPTH; depth += 1) {
    if (current.nodeType === ELEMENT_NODE) {
      const element = current as Element;
      if (ROOT_STOP_TAGS.has(element.localName.toLowerCase())) {
        return null;
      }
      if (isInteractiveControl(element)) {
        return element;
      }
    }
    current = getParentNode(current);
  }
  return null;
}

function findUniqueRegisteredDescendant(container: Element): HTMLElement | null {
  const indexed = controlOwners.get(container);
  if (!indexed) {
    return null;
  }
  let match: HTMLElement | null = null;
  for (const candidate of indexed) {
    if (!candidate.isConnected) {
      removeEntry(candidate);
      continue;
    }
    if (!isComposedDescendant(container, candidate)) {
      continue;
    }
    if (match !== null) {
      return null;
    }
    match = candidate;
  }
  if (entries.size === 0) {
    detachListeners();
  }
  return match;
}

function resolveOwnerFromNode(start: unknown): HTMLElement | null {
  const ancestor = findRegisteredAncestor(start);
  if (ancestor) {
    return ancestor;
  }
  const control = findInteractiveControl(start);
  return control ? findUniqueRegisteredDescendant(control) : null;
}

function resolveOwner(event: Event): HTMLElement | null {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
  for (const node of path) {
    if (entries.has(node as HTMLElement)) {
      return node as HTMLElement;
    }
  }
  return path.length > 0 ? resolveOwnerFromNode(path[0]) : null;
}

function getEventTarget(event: Event): EventTarget | null {
  const pathTarget = typeof event.composedPath === 'function' ? event.composedPath()[0] : undefined;
  return pathTarget ?? event.target;
}

function matchesFocusVisible(target: EventTarget | null, owner: HTMLElement): boolean {
  const candidate = target && typeof (target as Element).matches === 'function'
    ? (target as Element)
    : owner;
  try {
    return candidate.matches(':focus-visible');
  } catch {
    return false;
  }
}

function parseOpaqueLuminance(color: string): number | null {
  const match = RGB_COLOR_RE.exec(color.trim());
  if (!match) {
    return null;
  }
  const alphaRaw = match[4];
  const alpha = alphaRaw === undefined
    ? 1
    : alphaRaw.endsWith('%')
      ? Number.parseFloat(alphaRaw) / 100
      : Number.parseFloat(alphaRaw);
  if (!(alpha > 0.1)) {
    return null;
  }
  const r = Number.parseFloat(match[1]!);
  const g = Number.parseFloat(match[2]!);
  const b = Number.parseFloat(match[3]!);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function resolveTooltipTheme(owner: HTMLElement, doc: Document, win: Window | null): TooltipTheme {
  if (config.theme === 'dark' || config.theme === 'light') {
    return config.theme;
  }
  if (typeof win?.getComputedStyle === 'function') {
    let current: Node | null = owner;
    while (current) {
      if (current.nodeType === ELEMENT_NODE) {
        let bg = '';
        try {
          bg = win.getComputedStyle(current as Element).backgroundColor || '';
        } catch {
          bg = '';
        }
        const luminance = parseOpaqueLuminance(bg);
        if (luminance !== null) {
          return luminance < 128 ? 'dark' : 'light';
        }
        if (current === doc.documentElement) {
          break;
        }
      }
      current = getParentNode(current);
    }
  }
  if (doc.documentElement?.getAttribute('data-color-mode')?.toLowerCase() === 'dark') {
    return 'dark';
  }
  return win?.matchMedia?.('(prefers-color-scheme: dark)')?.matches ? 'dark' : 'light';
}

function getOriginalLabel(): string {
  return translate(ORIGINAL_LABEL_KEY, normalizeUiLanguage(config.uiLanguage));
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function clearPendingTimer(): void {
  if (pendingTimer !== null) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }
  pendingOwner = null;
}

function removeTooltipUi(): void {
  if (ui) {
    if (typeof ui.host.hidePopover === 'function') {
      try {
        ui.host.hidePopover();
      } catch {
        // Ignore when popover is already closed or not promoted.
      }
    }
    ui.host.remove();
    ui = null;
  }
  activeOwner = null;
}

function createTooltipUi(doc: Document): TooltipUi {
  const host = doc.createElement('div');
  host.id = HOST_ID;
  host.setAttribute(UI_ATTRIBUTE, 'true');
  host.setAttribute(OWNED_ATTRIBUTE, 'true');
  host.setAttribute('role', 'tooltip');
  host.setAttribute('translate', 'no');

  const shadow = host.attachShadow({mode: 'closed'});
  const style = doc.createElement('style');
  style.textContent = TOOLTIP_STYLES;

  const tooltip = doc.createElement('div');
  tooltip.className = 'fr-original-tooltip';

  const label = doc.createElement('span');
  label.className = 'fr-original-tooltip-label';

  const text = doc.createElement('span');
  text.className = 'fr-original-tooltip-text';

  tooltip.appendChild(label);
  tooltip.appendChild(text);
  shadow.appendChild(style);
  shadow.appendChild(tooltip);
  return {host, tooltip, label, text};
}

function mountTooltipHost(host: HTMLDivElement, owner: HTMLElement, baseContainer: HTMLElement): void {
  if (typeof host.showPopover === 'function') {
    host.setAttribute('popover', 'manual');
    baseContainer.appendChild(host);
    try {
      host.showPopover();
      return;
    } catch {
      host.removeAttribute('popover');
    }
  }
  const fallbackContainer = findOpenModalDialog(owner) ?? baseContainer;
  if (host.parentNode !== fallbackContainer) {
    fallbackContainer.appendChild(host);
  }
}

function showTooltip(owner: HTMLElement): void {
  const readOriginal = entries.get(owner)!;
  if (!owner.isConnected) {
    pruneDisconnectedEntries();
    return;
  }
  const original = readOriginal();
  if (!original || !original.trim()) {
    return;
  }
  const targetRect = typeof owner.getBoundingClientRect === 'function'
    ? owner.getBoundingClientRect()
    : null;
  if (!targetRect || (targetRect.width <= 0 && targetRect.height <= 0)) {
    return;
  }
  const doc = owner.ownerDocument;
  const baseContainer = doc.body ?? doc.documentElement;
  if (!baseContainer) {
    return;
  }

  const win = doc.defaultView ?? listenerWin;
  const currentUi = createTooltipUi(doc);
  ui = currentUi;
  currentUi.tooltip.setAttribute(THEME_ATTRIBUTE, resolveTooltipTheme(owner, doc, win));
  currentUi.label.textContent = getOriginalLabel();
  currentUi.text.textContent = original;
  currentUi.host.style.visibility = 'hidden';
  currentUi.host.style.left = '0px';
  currentUi.host.style.top = '0px';
  mountTooltipHost(currentUi.host, owner, baseContainer);

  const tooltipRect = currentUi.tooltip.getBoundingClientRect();
  const viewportWidth = win?.innerWidth || doc.documentElement?.clientWidth || 0;
  const viewportHeight = win?.innerHeight || doc.documentElement?.clientHeight || 0;
  const maxLeft = Math.max(VIEWPORT_MARGIN_PX, viewportWidth - tooltipRect.width - VIEWPORT_MARGIN_PX);
  const left = clamp(targetRect.left, VIEWPORT_MARGIN_PX, maxLeft);

  const aboveTop = targetRect.top - tooltipRect.height - TOOLTIP_GAP_PX;
  const belowTop = targetRect.bottom + TOOLTIP_GAP_PX;
  const top = aboveTop >= VIEWPORT_MARGIN_PX
    ? aboveTop
    : viewportHeight > 0
      ? Math.max(VIEWPORT_MARGIN_PX, Math.min(belowTop, viewportHeight - tooltipRect.height - VIEWPORT_MARGIN_PX))
      : belowTop;

  currentUi.host.style.left = `${left}px`;
  currentUi.host.style.top = `${top}px`;
  currentUi.host.style.visibility = '';
  activeOwner = owner;
}

function scheduleShow(owner: HTMLElement, delayMs: number): void {
  if (owner === activeOwner || owner === pendingOwner) {
    return;
  }
  clearPendingTimer();
  removeTooltipUi();
  pendingOwner = owner;
  pendingTimer = setTimeout(() => {
    pendingTimer = null;
    pendingOwner = null;
    showTooltip(owner);
  }, delayMs);
}

function handlePointerOver(event: Event): void {
  const owner = resolveOwner(event);
  if (!owner) return;
  scheduleShow(owner, HOVER_DELAY_MS);
}

function handleLeave(event: Event): void {
  const owner = resolveOwner(event);
  if (!owner) return;
  if (owner !== activeOwner && owner !== pendingOwner) return;
  const related = (event as PointerEvent | FocusEvent).relatedTarget;
  if (related && resolveOwnerFromNode(related) === owner) {
    return;
  }
  hideCompactOriginalTooltip(owner);
}

function handleFocusIn(event: Event): void {
  const owner = resolveOwner(event);
  if (!owner) return;
  const actualTarget = getEventTarget(event);
  if (!matchesFocusVisible(actualTarget, owner)) return;
  scheduleShow(owner, FOCUS_DELAY_MS);
}

function handleKeyDown(event: Event): void {
  if ((event as KeyboardEvent).key === 'Escape') {
    hideCompactOriginalTooltip();
  }
}

function handleVisibilityChange(): void {
  if (listenerDoc?.hidden) {
    hideCompactOriginalTooltip();
    pruneDisconnectedEntries();
  }
}

function handlePageHide(): void {
  hideCompactOriginalTooltip();
  pruneDisconnectedEntries();
}

function handleImmediateHide(): void {
  hideCompactOriginalTooltip();
}

function attachShadowRootListeners(root: ShadowRoot): void {
  root.addEventListener('pointerover', handlePointerOver);
  root.addEventListener('pointerout', handleLeave);
  root.addEventListener('focusin', handleFocusIn);
  root.addEventListener('focusout', handleLeave);
}

function detachShadowRootListeners(root: ShadowRoot): void {
  root.removeEventListener('pointerover', handlePointerOver);
  root.removeEventListener('pointerout', handleLeave);
  root.removeEventListener('focusin', handleFocusIn);
  root.removeEventListener('focusout', handleLeave);
}

function trackOwnerShadowRoot(owner: HTMLElement): void {
  const nextRoot = getOwnerShadowRoot(owner);
  const prevRoot = ownerShadowRoots.get(owner) ?? null;
  if (prevRoot === nextRoot) {
    return;
  }
  if (prevRoot) {
    untrackOwnerShadowRoot(owner);
  }
  if (!nextRoot) {
    return;
  }
  ownerShadowRoots.set(owner, nextRoot);
  const nextCount = (shadowRootCounts.get(nextRoot) ?? 0) + 1;
  shadowRootCounts.set(nextRoot, nextCount);
  if (nextCount === 1) {
    attachShadowRootListeners(nextRoot);
  }
}

function untrackOwnerShadowRoot(owner: HTMLElement): void {
  const root = ownerShadowRoots.get(owner);
  if (!root) {
    return;
  }
  ownerShadowRoots.delete(owner);
  const nextCount = shadowRootCounts.get(root)! - 1;
  if (nextCount <= 0) {
    shadowRootCounts.delete(root);
    detachShadowRootListeners(root);
  } else {
    shadowRootCounts.set(root, nextCount);
  }
}

function detachAllShadowRootListeners(): void {
  for (const root of shadowRootCounts.keys()) {
    detachShadowRootListeners(root);
  }
  shadowRootCounts.clear();
  ownerShadowRoots.clear();
}

function removeEntry(owner: HTMLElement): void {
  entries.delete(owner);
  unindexOwnerControl(owner);
  untrackOwnerShadowRoot(owner);
  if (activeOwner === owner || pendingOwner === owner) {
    hideCompactOriginalTooltip(owner);
  }
}

function pruneDisconnectedEntries(): void {
  let pruned = false;
  for (const owner of entries.keys()) {
    if (!owner.isConnected) {
      removeEntry(owner);
      pruned = true;
    }
  }
  if (pruned && entries.size === 0) {
    detachListeners();
  }
}

function attachListeners(doc: Document): void {
  const win = doc.defaultView ?? (typeof window !== 'undefined' ? window : null);
  listenerDoc = doc;
  listenerWin = win;
  doc.addEventListener('pointerover', handlePointerOver);
  doc.addEventListener('pointerout', handleLeave);
  doc.addEventListener('pointerdown', handleImmediateHide);
  doc.addEventListener('click', handleImmediateHide);
  doc.addEventListener('focusin', handleFocusIn);
  doc.addEventListener('focusout', handleLeave);
  doc.addEventListener('keydown', handleKeyDown);
  doc.addEventListener('scroll', handleImmediateHide, CAPTURE_PASSIVE_OPTION);
  doc.addEventListener('visibilitychange', handleVisibilityChange);
  win?.addEventListener('resize', handleImmediateHide, PASSIVE_OPTION);
  win?.addEventListener('pagehide', handlePageHide);
}

function detachListeners(): void {
  if (listenerDoc) {
    listenerDoc.removeEventListener('pointerover', handlePointerOver);
    listenerDoc.removeEventListener('pointerout', handleLeave);
    listenerDoc.removeEventListener('pointerdown', handleImmediateHide);
    listenerDoc.removeEventListener('click', handleImmediateHide);
    listenerDoc.removeEventListener('focusin', handleFocusIn);
    listenerDoc.removeEventListener('focusout', handleLeave);
    listenerDoc.removeEventListener('keydown', handleKeyDown);
    listenerDoc.removeEventListener('scroll', handleImmediateHide, true);
    listenerDoc.removeEventListener('visibilitychange', handleVisibilityChange);
    listenerDoc = null;
  }
  if (listenerWin) {
    listenerWin.removeEventListener('resize', handleImmediateHide);
    listenerWin.removeEventListener('pagehide', handlePageHide);
    listenerWin = null;
  }
}

/** 注册被直接替换为译文的紧凑元素及其原文读取函数；不改动目标元素属性或子节点。 */
export function registerCompactOriginalTooltip(owner: HTMLElement, readOriginal: () => string | null): void {
  if (IGNORED_TAGS.has(owner.localName.toLowerCase())) {
    return;
  }
  const wasEmpty = entries.size === 0;
  entries.set(owner, readOriginal);
  indexOwnerControl(owner);
  trackOwnerShadowRoot(owner);
  if (wasEmpty) {
    attachListeners(owner.ownerDocument);
  }
}

/** 注销元素；若它正处于悬停/聚焦状态则立即隐藏，全部注销后移除所有委托监听和宿主节点。 */
export function unregisterCompactOriginalTooltip(owner: HTMLElement): void {
  if (!entries.has(owner)) {
    return;
  }
  removeEntry(owner);
  if (entries.size === 0) {
    detachListeners();
  }
}

/** 隐藏当前原文提示；传入 owner 时仅在该元素为活跃或待显示目标时关闭。 */
export function hideCompactOriginalTooltip(owner?: HTMLElement): void {
  if (owner !== undefined && activeOwner !== owner && pendingOwner !== owner) {
    return;
  }
  clearPendingTimer();
  removeTooltipUi();
}

/** 清空全部注册项、取消计时器、移除封闭 Shadow 提示节点并卸载全部委托监听器。 */
export function cleanupCompactOriginalTooltip(): void {
  for (const owner of ownerControls.keys()) {
    unindexOwnerControl(owner);
  }
  entries.clear();
  detachAllShadowRootListeners();
  hideCompactOriginalTooltip();
  detachListeners();
}
