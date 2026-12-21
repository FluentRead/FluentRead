/**
 * @file src/features/full-page-translation/content/compactOriginalTooltip.ts
 * 文件职责：为双语模式下被原位替换为单译文的按钮、控件和紧凑界面元素提供悬停与键盘聚焦原文提示。
 * 主要内容：在不改动宿主元素任何属性或子节点的前提下，使用单一委托监听生命周期和按需创建的封闭 Shadow DOM 浮层展示原文；空闲或清理时零残留节点、零活跃监听器。 可核对的公开符号包括 registerCompactOriginalTooltip、unregisterCompactOriginalTooltip、hideCompactOriginalTooltip、cleanupCompactOriginalTooltip。
 * 模块边界：仅负责提示浮层的注册、延迟显示、视口钳制定位与生命周期清理，不决定翻译模式，也不修改被翻译元素或其文本。
 */
import {normalizeUiLanguage, translate} from '@/src/core/i18n';
import {config} from '@/src/services/config/store';

const HOST_ID = 'fluent-read-original-tooltip-container';
const UI_ATTRIBUTE = 'data-fluent-read-ui';
const OWNED_ATTRIBUTE = 'data-fr-translation-owned';
const ORIGINAL_LABEL_KEY = 'paragraphCopy.settings.content.original';
const HOVER_DELAY_MS = 260;
const FOCUS_DELAY_MS = 120;
const TOOLTIP_GAP_PX = 8;
const VIEWPORT_MARGIN_PX = 8;
const IGNORED_TAGS = new Set(['option', 'optgroup']);
const INTERACTIVE_CONTROL_TAGS = new Set(['a', 'button']);
const INTERACTIVE_CONTROL_ROLES = new Set(['button', 'tab', 'menuitem', 'link', 'switch']);
const ROOT_STOP_TAGS = new Set(['body', 'html']);
const MAX_INTERACTIVE_DESCENDANT_DEPTH = 4;
const ELEMENT_NODE = 1;
const DOCUMENT_FRAGMENT_NODE = 11;
const PASSIVE_OPTION: AddEventListenerOptions = {passive: true};
const CAPTURE_PASSIVE_OPTION: AddEventListenerOptions = {capture: true, passive: true};

const TOOLTIP_STYLES = [
  ':host{all:initial;position:fixed;display:block;z-index:2147483647;pointer-events:none;width:max-content;max-width:min(320px,calc(100vw - 16px));margin:0;padding:0;border:0;background:transparent;contain:layout style}',
  '.fr-original-tooltip{box-sizing:border-box;display:flex;align-items:baseline;gap:6px;max-width:100%;padding:5px 9px;border:1px solid rgba(31,35,40,.14);border-radius:6px;background:rgba(255,255,255,.97);box-shadow:0 4px 14px rgba(31,35,40,.14),0 1px 2px rgba(31,35,40,.06);color:#1f2328;font:12px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;overflow-wrap:anywhere;white-space:pre-wrap;letter-spacing:0}',
  '.fr-original-tooltip-label{flex:0 0 auto;color:#656d76;font-size:11px;font-weight:500}',
  '.fr-original-tooltip-text{min-width:0;color:inherit;overflow-wrap:anywhere;white-space:pre-wrap}',
  '@media (prefers-color-scheme: dark){.fr-original-tooltip{border-color:rgba(205,217,229,.18);background:rgba(34,39,46,.97);box-shadow:0 6px 18px rgba(1,4,9,.45),0 1px 2px rgba(1,4,9,.28);color:#e6edf3}.fr-original-tooltip-label{color:#8b949e}}',
].join('');

interface TooltipUi {
  readonly host: HTMLDivElement;
  readonly tooltip: HTMLDivElement;
  readonly label: HTMLSpanElement;
  readonly text: HTMLSpanElement;
}

const entries = new Map<HTMLElement, () => string | null>();
let ui: TooltipUi | null = null;
let listenerDoc: Document | null = null;
let listenerWin: Window | null = null;
let pendingTimer: ReturnType<typeof setTimeout> | null = null;
let pendingOwner: HTMLElement | null = null;
let activeOwner: HTMLElement | null = null;

function getParentNode(node: Node): Node | null {
  // 仅在 ShadowRoot（nodeType === 11）上读取 host，避免把 <a>.host 等字符串属性误当父节点。
  return node.parentElement
    ?? (node.nodeType === DOCUMENT_FRAGMENT_NODE && 'host' in node
      ? (node as ShadowRoot).host
      : node.parentNode);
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
  let match: HTMLElement | null = null;
  for (const candidate of entries.keys()) {
    if (!container.contains(candidate)) {
      continue;
    }
    if (match !== null) {
      return null;
    }
    match = candidate;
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

function showTooltip(owner: HTMLElement): void {
  const readOriginal = entries.get(owner)!;
  if (!owner.isConnected) {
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
  const container = doc.body ?? doc.documentElement;
  if (!container) {
    return;
  }

  const currentUi = createTooltipUi(doc);
  ui = currentUi;
  currentUi.label.textContent = getOriginalLabel();
  currentUi.text.textContent = original;
  currentUi.host.style.visibility = 'hidden';
  currentUi.host.style.left = '0px';
  currentUi.host.style.top = '0px';
  container.appendChild(currentUi.host);

  const tooltipRect = currentUi.tooltip.getBoundingClientRect();
  const win = doc.defaultView ?? listenerWin;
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
  if (!matchesFocusVisible(event.target, owner)) return;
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
  }
}

function handleImmediateHide(): void {
  hideCompactOriginalTooltip();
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
  win?.addEventListener('pagehide', handleImmediateHide);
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
    listenerWin.removeEventListener('pagehide', handleImmediateHide);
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
  if (wasEmpty) {
    attachListeners(owner.ownerDocument);
  }
}

/** 注销元素；若它正处于悬停/聚焦状态则立即隐藏，全部注销后移除所有委托监听和宿主节点。 */
export function unregisterCompactOriginalTooltip(owner: HTMLElement): void {
  if (!entries.delete(owner)) {
    return;
  }
  if (activeOwner === owner || pendingOwner === owner) {
    hideCompactOriginalTooltip(owner);
  }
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
  entries.clear();
  hideCompactOriginalTooltip();
  detachListeners();
}
