/**
 * @file src/features/video-subtitle/content/videoPlayerBinding.ts
 * 文件职责：把字幕入口和菜单绑定到定位器选中的视频播放器，并在信息流、全屏及原生控件重挂载时保持稳定。
 * 主要内容：以画中画、全屏与多语言设置控件为锚点维护入口顺序，移动 YouTube 仅在已验证同视频容器中认领外部底部右控制组和交互；X 站点（含信息流外层包装节点）始终等待真实原生控制栏挂载，绝不在原生控制栏出现前弹出右下角独立 fallback 图标；独立 fallback 入口默认隐藏，仅在指针于播放器右下角区域持续停留后平滑显现，并带离开缓冲与菜单/焦点锁定，避免常驻遮挡与边界抖动；触屏或窄视口菜单使用安全可见视口宿主，桌面菜单按媒体坐标校准，整块迁移保留节点与既有焦点；在已认领的局部播放器范围清理自身入口副本，管理 fallback、进度徽标和禁用清理。
 * 模块边界：只管理 FluentRead 播放器节点的挂载位置与事件；公开菜单宿主校准供既有布局帧调用，不重扫播放器或重建入口；按钮行为、菜单内容和字幕业务由调用方注入。
 */

import {htmlMediaForPlayer, playerOwnsMedia} from './htmlMedia';
import {
  isXHostPage,
  markVideoUi,
  VIDEO_FALLBACK_CONTROLS_CLASS,
  VIDEO_FALLBACK_VISIBLE_ATTRIBUTE,
  VIDEO_PLAYER_ACTIVE_ATTRIBUTE,
  VIDEO_PLAYER_HOST_CLASS,
  VIDEO_PLAYER_PROGRESS_ATTRIBUTE,
  VIDEO_RIGHT_CONTROLS_SELECTOR,
  VIDEO_X_SETTINGS_CONTROL_SELECTOR,
} from './ui';
import type {VideoPlayerLocator, VideoPlayerTarget} from './videoPlayerLocator';
import {getYoutubeSubtitleControlsScope, isYoutubeShortsControlsScope} from './youtubeControlsScope';
import {getVisibleSubtitleControlEntries} from './subtitleControlLayout';
import {getFullscreenElement, onFullscreenChange} from '@/src/platform/dom/fullscreen';
import {getSafeVisualViewportRect, getVisualViewportRect, type VisualViewportRect} from '@/src/platform/dom/visualViewport';

export interface VideoPlayerBindingState {
  readonly enabled: boolean;
  readonly progress?: number | null;
  readonly progressLabel?: string;
}

export interface VideoPlayerBindingOptions {
  readonly locator: VideoPlayerLocator;
  readonly document?: Document;
  readonly getState: () => VideoPlayerBindingState;
  readonly createButton: () => HTMLButtonElement;
  readonly createMenu?: (target: VideoPlayerTarget) => HTMLElement | null;
  readonly onButtonClick?: (event: MouseEvent, target: VideoPlayerTarget) => void;
}

export interface VideoPlayerBinding {
  sync(): void;
  syncMenuHost(): void;
  getTarget(): VideoPlayerTarget | null;
  destroy(): void;
}

const VIDEO_PLAYER_FULLSCREEN_ATTRIBUTE = 'data-fluent-read-video-fullscreen';
export const FALLBACK_CORNER_DWELL_MS = 500;
export const FALLBACK_HIDE_GRACE_MS = 320;
export const FALLBACK_TOUCH_HIDE_MS = 3000;

/** 仅在指针停留在播放器右下角热区时触发独立 fallback 图标，避免观影时常驻或误触闪现。 */
export function isPointInFallbackCorner(
  rect: Pick<DOMRect, 'left' | 'top' | 'right' | 'bottom' | 'width' | 'height'>,
  clientX: number,
  clientY: number,
): boolean {
  if (rect.width <= 0 || rect.height <= 0) return false;
  if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) return false;
  const zoneWidth = Math.min(136, Math.max(84, rect.width * 0.28));
  const zoneHeight = Math.min(116, Math.max(72, rect.height * 0.24));
  return clientX >= rect.right - zoneWidth && clientY >= rect.bottom - zoneHeight;
}
const FULLSCREEN_CONTROL_SELECTOR = [
  '.ytp-fullscreen-button', '[data-testid*="fullscreen" i]',
  '[aria-label*="Full screen" i]', '[aria-label*="Fullscreen" i]',
  '[aria-label*="全屏"]', '[aria-label*="全螢幕"]',
  '[aria-label*="フルスクリーン"]', '[aria-label*="전체 화면"]',
  '[aria-label*="Pantalla completa" i]', '[aria-label*="Plein écran" i]', '[aria-label*="Vollbild" i]',
  '[title*="Full screen" i]', '[title*="Fullscreen" i]', '[title*="全屏"]', '[title*="全螢幕"]',
  '[title*="フルスクリーン"]', '[title*="전체 화면"]',
].join(', ');
const PICTURE_IN_PICTURE_CONTROL_SELECTOR = [
  '[data-testid*="pictureInPicture" i]', '[data-testid*="pipButton" i]',
  '[aria-label*="Picture in picture" i]', '[aria-label*="Picture-in-picture" i]',
  '[aria-label*="画中画"]', '[aria-label*="子母畫面"]',
  '[aria-label*="ピクチャー"]', '[aria-label*="화면 속 화면"]',
  '[title*="Picture in picture" i]', '[title*="Picture-in-picture" i]', '[title*="画中画"]', '[title*="子母畫面"]',
].join(', ');

function isXPlayer(player: HTMLElement, view: Window): boolean {
  return player.getAttribute('data-testid') === 'videoPlayer'
    || Boolean(player.querySelector('[data-testid="videoPlayer"]'))
    || isXHostPage(view.location);
}

function isConnected(element: Element | null): element is Element {
  return Boolean(element && element.isConnected !== false);
}

/** 只匹配站点自己的控件；FluentRead 菜单里的“设置”等按钮不能被当作原生控制栏。 */
function nativeControl(root: HTMLElement, selector: string): HTMLElement | null {
  return Array.from(root.querySelectorAll<HTMLElement>(selector)).find(control => !control.closest('.fluent-read-video-ui')) || null;
}

function nativeControls(player: HTMLElement, scope: HTMLElement): HTMLElement | null {
  const youtube = player.querySelector<HTMLElement>(VIDEO_RIGHT_CONTROLS_SELECTOR);
  if (youtube) return youtube;
  if (scope !== player) {
    // mweb 的右组可能只有一个全屏按钮；不能按“至少两个按钮”向上选中包含顶部设置的整层 overlay。
    const mobile = scope.querySelector<HTMLElement>('ytm-custom-control ytm-watch-player-controls #player-control-overlay .player-controls-bottom-right');
    if (mobile && nativeControl(mobile, FULLSCREEN_CONTROL_SELECTOR)) return mobile;
  }
  const anchor = nativeControl(player, FULLSCREEN_CONTROL_SELECTOR)
    || nativeControl(player, PICTURE_IN_PICTURE_CONTROL_SELECTOR) || nativeControl(player, VIDEO_X_SETTINGS_CONTROL_SELECTOR);
  if (!anchor) return null;
  let current = anchor.parentElement;
  while (current && current !== player) {
    // 自己的入口不能让单按钮 tooltip 包装层被误识别为完整控制栏。
    if (Array.from(current.querySelectorAll('button, [role="button"]'))
      .filter(control => !control.closest('.fluent-read-video-ui')).length >= 2) return current;
    current = current.parentElement;
  }
  return anchor.parentElement;
}

/** 插在原生按钮所属的直接子节点旁，保留站点的 tooltip 包装和点击事件。 */
function insertionAnchor(host: HTMLElement, button: HTMLButtonElement): Element | null {
  const fullscreen = host.querySelector<HTMLElement>(FULLSCREEN_CONTROL_SELECTOR);
  let control: Element | null = fullscreen || host.querySelector<HTMLElement>(PICTURE_IN_PICTURE_CONTROL_SELECTOR);
  if (!control) return null;
  while (control.parentElement !== host) control = control.parentElement!;
  if (fullscreen) return control;
  const next = control.nextElementSibling;
  return next === button ? button.nextElementSibling : next;
}

function playerIsFocused(player: HTMLElement, document: Document): boolean {
  const active = document.activeElement;
  return Boolean(active && (active === player || player.contains(active)));
}

function playerIsHovered(player: HTMLElement): boolean {
  try {
    return player.matches(':hover');
  } catch {
    return false;
  }
}

function setProgress(button: HTMLButtonElement, state: VideoPlayerBindingState): void {
  const value = state.progress;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    button.removeAttribute(VIDEO_PLAYER_PROGRESS_ATTRIBUTE);
    button.removeAttribute('aria-valuenow');
    return;
  }
  const percentage = Math.round(Math.max(0, Math.min(1, value)) * 100);
  button.setAttribute(VIDEO_PLAYER_PROGRESS_ATTRIBUTE, state.progressLabel || `${percentage}%`);
  button.setAttribute('aria-valuenow', String(percentage));
}

export function createVideoPlayerBinding(options: VideoPlayerBindingOptions): VideoPlayerBinding {
  const document = options.document || window.document;
  const view = document.defaultView || window;
  let target: VideoPlayerTarget | null = null;
  let button: HTMLButtonElement | null = null;
  let menu: HTMLElement | null = null;
  let menuHost: HTMLElement | null = null;
  let menuPointer: {node: HTMLElement; value: string; priority: string} | null = null;
  let menuBoundsOverride: {node: HTMLElement; bottom: string; right: string; maxHeight: string} | null = null;
  let host: HTMLElement | null = null;
  let ownedScope: HTMLElement | null = null;
  let before: Element | null = null;
  let fallback: HTMLElement | null = null;
  let fallbackHost: HTMLElement | null = null;
  let fallbackRevealed = false;
  let pointerInCorner = false;
  let fallbackDwellTimer: ReturnType<typeof setTimeout> | undefined;
  let fallbackHideTimer: ReturnType<typeof setTimeout> | undefined;
  let destroyed = false;
  let cleaningNodes = false;
  const coarsePointer = view.matchMedia?.('(pointer: coarse)');
  const subscribedViewport = view.visualViewport;
  let safeViewport: VisualViewportRect | undefined;
  let viewportKey = '';
  let viewportFullscreen: Element | null | undefined;
  const invalidateViewport = () => {safeViewport = undefined;};
  const readSafeViewport = (): VisualViewportRect => {
    const viewport = getVisualViewportRect(view);
    const fullscreen = getFullscreenElement(document);
    const key = [viewport.left, viewport.top, viewport.width, viewport.height].join(':');
    if (!safeViewport || key !== viewportKey || viewportFullscreen !== fullscreen) {
      safeViewport = getSafeVisualViewportRect(view);
      viewportKey = key;
      viewportFullscreen = fullscreen;
    }
    return safeViewport;
  };
  const viewportPresentation = () => Boolean(coarsePointer?.matches) || readSafeViewport().width <= 600;
  const viewportRoot = (): Element => getFullscreenElement(document) || document.documentElement || document.body;
  const menuHostParent = (scope: HTMLElement): Element => viewportPresentation() ? viewportRoot() : scope;
  // 属性随 DOM 深复制而保留；只识别本实例入口的副本，不按公共 id 删除其他实例或页面节点。
  const buttonOwner = `${Date.now()}-${Math.random()}`;
  const buttonOwnerAttribute = 'data-fluent-read-video-binding-owner';
  const ownedButtonSelector = `button[${buttonOwnerAttribute}="${buttonOwner}"]`;
  // 通用定位器可能回退到页面根；入口副本修复不能因此扩大为全页查询和清理。
  const scopeForOwnedCopies = (scope: HTMLElement): HTMLElement | null =>
    scope === document.body || scope === document.documentElement ? null : scope;
  const activePlayers = new WeakSet<HTMLElement>();
  const positionedPlayers = new WeakSet<HTMLElement>();
  const previousPositions = new WeakMap<HTMLElement, {value: string; priority: string}>();

  const removeClonedButtons = (scope: HTMLElement | null, liveButton: HTMLButtonElement | null) => {
    if (!scope) return;
    const previouslyCleaning = cleaningNodes;
    cleaningNodes = true;
    try {
      for (const candidate of scope.querySelectorAll<HTMLButtonElement>(ownedButtonSelector)) {
        if (candidate !== liveButton) candidate.remove();
      }
    } finally {
      cleaningNodes = previouslyCleaning;
    }
  };

  const restoreMenuPointer = () => {
    if (!menuPointer) return;
    const {node, value, priority} = menuPointer;
    if (node.style.getPropertyValue('pointer-events') === 'auto' && node.style.getPropertyPriority('pointer-events') === 'important') {
      if (value) node.style.setProperty('pointer-events', value, priority);
      else node.style.removeProperty('pointer-events');
    }
    menuPointer = null;
  };

  const restoreMenuBounds = () => {
    if (!menuBoundsOverride) return;
    const {node, bottom, right, maxHeight} = menuBoundsOverride;
    for (const [name, previous] of [['bottom', bottom], ['right', right], ['max-height', maxHeight]] as const) {
      if (previous) node.style.setProperty(name, previous);
      else node.style.removeProperty(name);
    }
    menuBoundsOverride = null;
  };

  const clearFallbackInlineStyles = (node: HTMLElement) => {
    for (const name of ['bottom', 'right', 'opacity', 'visibility', 'pointer-events']) {
      node.style.removeProperty(name);
    }
  };

  const restoreFallbackFromHost = (player: HTMLElement, node: HTMLElement) => {
    if (!fallbackHost) return;
    if (node.parentElement === fallbackHost) moveWithFocus(node, player);
    clearFallbackInlineStyles(node);
    fallbackHost.remove();
    fallbackHost = null;
  };

  const createOverlayHost = (className: string): HTMLElement => {
    const node = document.createElement('div');
    node.className = className;
    markVideoUi(node);
    for (const [name, value] of Object.entries({position: 'absolute', left: '0', top: '0',
      margin: '0', padding: '0', border: '0', 'box-sizing': 'border-box',
      'pointer-events': 'none', 'z-index': '2147483646', 'transform-origin': '0 0', overflow: 'visible'})) {
      node.style.setProperty(name, value, 'important');
    }
    return node;
  };

  const cleanNodes = () => {
    cleaningNodes = true;
    const buttonToRemove = button;
    const menuToRemove = menu;
    const menuHostToRemove = menuHost;
    const fallbackToRemove = fallback;
    const fallbackHostToRemove = fallbackHost;
    const hostToClean = host;
    const scopeToClean = ownedScope;
    button = null;
    menu = null;
    menuHost = null;
    fallback = null;
    fallbackHost = null;
    host = null;
    ownedScope = null;
    before = null;
    try {
      restoreMenuPointer();
      restoreMenuBounds();
      if (fallbackToRemove) clearFallbackInlineStyles(fallbackToRemove);
      removeClonedButtons(scopeToClean, buttonToRemove);
      removeClonedButtons(hostToClean, buttonToRemove);
      buttonToRemove?.remove();
      menuToRemove?.remove();
      menuHostToRemove?.remove();
      fallbackToRemove?.remove();
      fallbackHostToRemove?.remove();
    } finally {
      cleaningNodes = false;
    }
  };

  const clearDwellTimer = () => {
    if (fallbackDwellTimer === undefined) return;
    clearTimeout(fallbackDwellTimer);
    fallbackDwellTimer = undefined;
  };

  const clearHideTimer = () => {
    if (fallbackHideTimer === undefined) return;
    clearTimeout(fallbackHideTimer);
    fallbackHideTimer = undefined;
  };

  const resetFallbackVisibility = (player?: HTMLElement | null) => {
    clearDwellTimer();
    clearHideTimer();
    fallbackRevealed = false;
    pointerInCorner = false;
    player?.removeAttribute(VIDEO_FALLBACK_VISIBLE_ATTRIBUTE);
  };

  const isFallbackPinned = (): boolean =>
    Boolean(menu && !menu.hidden) || Boolean(fallback && playerIsFocused(fallback, document));

  const isExternalShortsFallback = (next: VideoPlayerTarget): boolean => {
    const scope = controlsScope(next);
    return scope !== next.player && isYoutubeShortsControlsScope(next.player, next.video);
  };

  const syncFallbackVisibilityAttr = (player: HTMLElement) => {
    const shortsExternal = Boolean(target && target.player === player && fallback && fallbackHost && fallback.parentElement === fallbackHost);
    const visible = Boolean(fallback && host === fallback && (fallbackRevealed || isFallbackPinned() || (shortsExternal && isInteractive(target!))));
    const nextValue = String(visible);
    if (player.getAttribute(VIDEO_FALLBACK_VISIBLE_ATTRIBUTE) !== nextValue) {
      player.setAttribute(VIDEO_FALLBACK_VISIBLE_ATTRIBUTE, nextValue);
    }
    if (shortsExternal) {
      fallback!.style.setProperty('opacity', visible ? '1' : '0', 'important');
      fallback!.style.setProperty('visibility', visible ? 'visible' : 'hidden', 'important');
      fallback!.style.setProperty('pointer-events', visible ? 'auto' : 'none', 'important');
    }
  };

  const scheduleFallbackHide = (delay = FALLBACK_HIDE_GRACE_MS) => {
    if (fallbackHideTimer !== undefined) return;
    fallbackHideTimer = setTimeout(() => {
      fallbackHideTimer = undefined;
      if (!target || isFallbackPinned()) return;
      fallbackRevealed = false;
      syncFallbackVisibilityAttr(target.player);
    }, delay);
  };

  const revealFallback = (selected: VideoPlayerTarget) => {
    fallbackRevealed = true;
    if (!fallback || host !== fallback) sync();
    else syncFallbackVisibilityAttr(selected.player);
  };

  const isFallbackEligible = (next: VideoPlayerTarget): boolean =>
    !isXPlayer(next.player, view) && (!host || host === fallback);

  const isEventInFallbackUi = (node: EventTarget | null): boolean =>
    node instanceof Node && (Boolean(fallback?.contains(node)) || Boolean(menu && !menu.hidden && menu.contains(node)));

  const isPointInFallbackTarget = (selected: VideoPlayerTarget, clientX: number, clientY: number): boolean => {
    if (isPointInFallbackCorner(selected.player.getBoundingClientRect(), clientX, clientY)) return true;
    if (!fallback || !fallbackHost || fallback.parentElement !== fallbackHost) return false;
    const rect = fallback.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0
      && clientX >= rect.left - 12 && clientX <= rect.right + 12
      && clientY >= rect.top - 12 && clientY <= rect.bottom + 12;
  };

  const removePlayerMark = (player: HTMLElement | null) => {
    if (!player) return;
    player.classList.remove(VIDEO_PLAYER_HOST_CLASS);
    player.removeAttribute(VIDEO_PLAYER_ACTIVE_ATTRIBUTE);
    player.removeAttribute(VIDEO_FALLBACK_VISIBLE_ATTRIBUTE);
    player.removeAttribute(VIDEO_PLAYER_FULLSCREEN_ATTRIBUTE);
    if (positionedPlayers.has(player)) {
      const previous = previousPositions.get(player)!;
      // 站点可能在挂载后更新自己的定位；只恢复仍由我们持有的声明。
      if (player.style.position === 'relative'
        && (!player.style.getPropertyPriority || player.style.getPropertyPriority('position') === 'important')) {
        if (previous.value) player.style.setProperty('position', previous.value, previous.priority);
        else player.style.position = '';
      }
      positionedPlayers.delete(player);
      previousPositions.delete(player);
    }
  };

  const ensureContainingBlock = (player: HTMLElement) => {
    if (positionedPlayers.has(player)) return;
    let position = '';
    try {
      position = view.getComputedStyle?.(player)?.position || '';
    } catch {
      position = '';
    }
    if (position !== 'static') return;
    previousPositions.set(player, {value: player.style.position, priority: player.style.getPropertyPriority?.('position') || ''});
    player.style.setProperty('position', 'relative', 'important');
    positionedPlayers.add(player);
  };

  const controlsScope = (next: VideoPlayerTarget): HTMLElement => {
    try {
      const scope = getYoutubeSubtitleControlsScope(next.player, next.video);
      const fullscreen = getFullscreenElement(document);
      // HTML 全屏可能只带入 movie_player；兄弟控制层不在全屏子树时不得继续持有外部入口。
      return fullscreen && !fullscreen.contains(scope) ? next.player : scope;
    } catch {
      // 宿主页可覆写 matches/closest；无法确认兄弟层身份时保留原播放器边界。
      return next.player;
    }
  };
  const isInteractive = (next: VideoPlayerTarget): boolean =>
    Boolean(htmlMediaForPlayer(next.player)) || next.fullscreen || next.interacting || activePlayers.has(next.player) || playerIsHovered(controlsScope(next)) || playerIsFocused(controlsScope(next), document)
    || Boolean(menu && !menu.hidden && playerIsFocused(menu, document));

  const moveWithFocus = (node: HTMLElement, parent: Element) => {
    if (node.parentElement === parent) return;
    const active = document.activeElement;
    const restoreFocus = active instanceof Element && node.contains(active);
    parent.appendChild(node);
    if (restoreFocus && active.isConnected && document.activeElement !== active) {
      (active as HTMLElement).focus?.({preventScroll: true});
    }
  };

  const menuRenderParent = (next: VideoPlayerTarget, scope: HTMLElement, ownedMenu: HTMLElement): HTMLElement => {
    const viewport = Boolean(htmlMediaForPlayer(next.player)) || viewportPresentation();
    if (viewport) ownedMenu.dataset.presentation = 'viewport';
    else delete ownedMenu.dataset.presentation;
    if (!viewport && scope === next.player) return next.player;
    const playerRect = next.player.getBoundingClientRect();
    let rect: {left: number; top: number; width: number; height: number} = playerRect;
    let width = next.player.clientWidth || playerRect.width, height = next.player.clientHeight || playerRect.height;
    if (viewport) {
      const safe = readSafeViewport(), fullscreen = getFullscreenElement(document)?.getBoundingClientRect();
      const left = fullscreen ? Math.max(safe.left, fullscreen.left) : safe.left;
      const top = fullscreen ? Math.max(safe.top, fullscreen.top) : safe.top;
      const right = fullscreen ? Math.min(safe.right, fullscreen.right) : safe.right;
      const bottom = fullscreen ? Math.min(safe.bottom, fullscreen.bottom) : safe.bottom;
      width = Math.max(0, right - left); height = Math.max(0, bottom - top);
      rect = {left, top, width, height};
    } else if (width <= 0 || height <= 0 || playerRect.width <= 0 || playerRect.height <= 0) return next.player;
    if (!menuHost) menuHost = createOverlayHost('fluent-read-video-menu-host');
    moveWithFocus(menuHost, viewport ? viewportRoot() : scope);
    if (viewport) menuHost.dataset.presentation = 'viewport';
    else delete menuHost.dataset.presentation;
    menuHost.style.setProperty('position', viewport ? 'fixed' : 'absolute', 'important');
    menuHost.style.setProperty('overflow', viewport ? 'hidden' : 'visible', 'important');
    menuHost.style.setProperty('width', `${width}px`, 'important');
    menuHost.style.setProperty('height', `${height}px`, 'important');
    menuHost.style.setProperty('transform', 'none', 'important');
    const base = menuHost.getBoundingClientRect();
    if (width <= 0 || height <= 0 || base.width <= 0 || base.height <= 0) {
      menuHost.style.setProperty('visibility', 'hidden', 'important');
      return viewport ? menuHost : next.player;
    }
    menuHost.style.setProperty('visibility', 'visible', 'important');
    const sx = base.width / width, sy = base.height / height;
    menuHost.style.setProperty('transform', `translate(${(rect.left - base.left) / sx}px, ${(rect.top - base.top) / sy}px) scale(${rect.width / base.width}, ${rect.height / base.height})`, 'important');
    return menuHost;
  };

  const computeExternalFallbackOffset = (next: VideoPlayerTarget, playerRect: DOMRect, width: number, height: number): {right: number; bottom: number} => {
    const scaleX = playerRect.width / width;
    const scaleY = playerRect.height / height;
    let right = 8;
    let bottom = 8;
    const obstacles = getVisibleSubtitleControlEntries(next.player).filter(({element}) => !next.player.contains(element));
    const slotSize = 44;
    const liftAboveBottomObstacles = () => {
      const buttonLeft = playerRect.right - (right + slotSize) * scaleX;
      const buttonRight = playerRect.right - right * scaleX;
      for (const {element, rect} of obstacles) {
        // 右侧竖向操作栏由水平左移避让，避免把按钮整体顶到操作栏上方。
        if (element.matches('.ytReelPlayerOverlayViewModelActionsContainer')) continue;
        if (rect.right > buttonLeft && rect.left < buttonRight
          && rect.top >= playerRect.top + playerRect.height * 0.65 && rect.top < playerRect.bottom) {
          bottom = Math.max(bottom, Math.round((playerRect.bottom - rect.top) / scaleY) + 8);
        }
      }
    };
    liftAboveBottomObstacles();
    for (const {rect} of obstacles) {
      const buttonTop = playerRect.bottom - (bottom + slotSize) * scaleY;
      const buttonBottom = playerRect.bottom - bottom * scaleY;
      if (rect.bottom > buttonTop && rect.top < buttonBottom
        && rect.left > playerRect.left + playerRect.width * 0.5 && rect.left < playerRect.right) {
        right = Math.max(right, Math.round((playerRect.right - rect.left) / scaleX) + 8);
      }
    }
    // 右侧操作栏把按钮向左推开后，必须按新的水平位置再次避开底部 metapanel。
    liftAboveBottomObstacles();
    return {
      right: Math.min(right, Math.max(8, Math.floor(width - 56))),
      bottom: Math.min(bottom, Math.max(8, Math.floor(height - 56))),
    };
  };

  const alignFallbackHost = (next: VideoPlayerTarget, scope: HTMLElement, node: HTMLElement): {right: number; bottom: number; height: number} | null => {
    if (!isExternalShortsFallback(next)) {
      restoreFallbackFromHost(next.player, node);
      return null;
    }
    const playerRect = next.player.getBoundingClientRect();
    const width = next.player.clientWidth || playerRect.width;
    const height = next.player.clientHeight || playerRect.height;
    if (width <= 0 || height <= 0 || playerRect.width <= 0 || playerRect.height <= 0) return null;
    if (!fallbackHost) fallbackHost = createOverlayHost('fluent-read-video-fallback-host');
    moveWithFocus(fallbackHost, scope);
    fallbackHost.style.setProperty('width', `${width}px`, 'important');
    fallbackHost.style.setProperty('height', `${height}px`, 'important');
    fallbackHost.style.setProperty('transform', 'none', 'important');
    const base = fallbackHost.getBoundingClientRect();
    if (base.width <= 0 || base.height <= 0) return null;
    const sx = base.width / width, sy = base.height / height;
    fallbackHost.style.setProperty('transform', `translate(${(playerRect.left - base.left) / sx}px, ${(playerRect.top - base.top) / sy}px) scale(${playerRect.width / base.width}, ${playerRect.height / base.height})`, 'important');
    if (node.parentElement !== fallbackHost) moveWithFocus(node, fallbackHost);
    const offset = computeExternalFallbackOffset(next, playerRect, width, height);
    node.style.setProperty('right', `${offset.right}px`, 'important');
    node.style.setProperty('bottom', `${offset.bottom}px`, 'important');
    return {...offset, height};
  };

  const syncOwnedMenuHost = (next: VideoPlayerTarget, scope: HTMLElement) => {
    const fallbackOffset = fallback && host === fallback ? alignFallbackHost(next, scope, fallback) : null;
    if (menu) {
      const parent = menuRenderParent(next, scope, menu);
      moveWithFocus(menu, parent);
      if (parent === menuHost) {
        if (!menuPointer) menuPointer = {node: menu, value: menu.style.getPropertyValue('pointer-events'), priority: menu.style.getPropertyPriority('pointer-events')};
        menu.style.setProperty('pointer-events', 'auto', 'important');
      } else restoreMenuPointer();
      if (parent === menuHost && menu.dataset.presentation !== 'viewport' && fallbackOffset) {
        if (!menuBoundsOverride || menuBoundsOverride.node !== menu) {
          restoreMenuBounds();
          menuBoundsOverride = {
            node: menu,
            bottom: menu.style.getPropertyValue('bottom'),
            right: menu.style.getPropertyValue('right'),
            maxHeight: menu.style.getPropertyValue('max-height'),
          };
        }
        const menuBottom = fallbackOffset.bottom + 42;
        menu.style.setProperty('bottom', `${menuBottom}px`, 'important');
        menu.style.setProperty('right', `${fallbackOffset.right}px`, 'important');
        menu.style.setProperty('max-height', `${Math.max(120, fallbackOffset.height - menuBottom - 8)}px`, 'important');
      } else restoreMenuBounds();
      markVideoUi(menu);
      if (parent === next.player) {menuHost?.remove(); menuHost = null;}
    } else {restoreMenuBounds(); menuHost?.remove(); menuHost = null;}
  };

  const ensureFallback = (next: VideoPlayerTarget, scope: HTMLElement): HTMLElement => {
    const external = scope !== next.player && isYoutubeShortsControlsScope(next.player, next.video);
    const expectedParent = external && fallbackHost ? fallbackHost : next.player;
    if (!fallback || (fallback.parentElement !== expectedParent && fallback.parentElement !== next.player && fallback.parentElement !== fallbackHost)) {
      fallback?.remove();
      fallback = scope.querySelector<HTMLElement>(`.${VIDEO_FALLBACK_CONTROLS_CLASS}`) || document.createElement('div');
      fallback.className = VIDEO_FALLBACK_CONTROLS_CLASS;
      markVideoUi(fallback);
    }
    if (!external) restoreFallbackFromHost(next.player, fallback);
    if (!external && fallback.parentElement !== next.player) next.player.appendChild(fallback);
    if (external) alignFallbackHost(next, scope, fallback);
    return fallback;
  };

  const place = (next: VideoPlayerTarget): void => {
    const scope = controlsScope(next);
    const nextOwnedScope = scopeForOwnedCopies(scope);
    // 站点可保留旧控制组并追加深复制组；只清 host 会漏掉同播放器内无监听的入口。
    // 保留此前认领的局部范围，第二视频或重挂使范围收缩时仍能清除自身旧副本。
    if (ownedScope !== nextOwnedScope) removeClonedButtons(ownedScope, button);
    ownedScope = nextOwnedScope;
    removeClonedButtons(ownedScope, button);
    const preferred = nativeControls(next.player, scope);
    // X 的控制栏在悬浮后才挂载；信息流外层包装节点也可能不含 data-testid="videoPlayer"。
    // 始终等待真实原生控制栏，不在 X 视频右下角创建独立 fallback 图标，避免控制栏未显示时抢先弹出。
    if (!preferred && isXPlayer(next.player, view)) {
      // 原生控制栏的生命周期不代表用户结束菜单操作；保留已打开的菜单及焦点。
      if (menu && (menu.parentElement === next.player || menu.parentElement === menuHost) && !menu.hidden) {
        syncOwnedMenuHost(next, scope);
        removeClonedButtons(host, button);
        button?.remove();
        host = null;
        return;
      }
      cleanNodes();
      removePlayerMark(next.player);
      return;
    }
    const currentHostBelongs = host && host.parentElement && scope.contains(host);
    if (!currentHostBelongs) {
      removeClonedButtons(host, button);
      host = null;
    }

    if (!host) {
      if (preferred) host = preferred;
      else if (isInteractive(next) || fallbackRevealed || (menuHost && menu && !menu.hidden)) host = ensureFallback(next, scope);
      else {
        cleanNodes();
        return;
      }
    } else if (preferred && preferred !== host) {
      // 原生控件真正重挂载后才换宿主；仅 display/opacity 变化不会触发此分支。
      removeClonedButtons(host, button);
      if (fallbackHost) restoreFallbackFromHost(next.player, fallback!);
      host = preferred;
    } else if (fallback && host === fallback) {
      host = ensureFallback(next, scope);
    }

    removeClonedButtons(host, button);
    ensureContainingBlock(next.player);
    if (!button) {
      button = options.createButton();
      button.setAttribute(buttonOwnerAttribute, buttonOwner);
      markVideoUi(button);
      button.addEventListener('click', (event) => {
        if (target) options.onButtonClick?.(event, target);
      });
    }
    setProgress(button, options.getState());
    before = insertionAnchor(host, button);
    if (button.parentElement !== host || button.nextElementSibling !== before) host.insertBefore(button, before);

    if (options.createMenu) {
      if (!menu || (menu.parentElement !== next.player && menu.parentElement !== menuHost)) {
        restoreMenuPointer();
        menu?.remove();
        menu = options.createMenu(next);
      }
      syncOwnedMenuHost(next, scope);
    }
    next.player.classList.add(VIDEO_PLAYER_HOST_CLASS);
    next.player.setAttribute(VIDEO_PLAYER_ACTIVE_ATTRIBUTE, String(isInteractive(next)));
    next.player.setAttribute(VIDEO_PLAYER_FULLSCREEN_ATTRIBUTE, String(next.fullscreen));
    if (fallback && host === fallback) {
      if (fallbackRevealed && !pointerInCorner && !isFallbackPinned()) scheduleFallbackHide();
      syncFallbackVisibilityAttr(next.player);
    } else {
      resetFallbackVisibility(next.player);
    }
  };

  const OWNED_UI_SELECTOR = '.fluent-read-video-ui, [data-fluent-read-owned="true"], [data-fluent-read-ui], [data-fr-page-notice-host]';
  let observedControlsScope: HTMLElement | null = null;
  const observeControlsScope = (nextScope: HTMLElement | null) => {
    if (!controlsObserver || observedControlsScope === nextScope) return;
    if (observedControlsScope) controlsObserver.disconnect();
    observedControlsScope = nextScope;
    if (nextScope) {
      controlsObserver.observe(nextScope, {childList: true, subtree: true, attributes: true, attributeFilter: ['aria-label', 'title', 'data-testid']});
    }
  };
  const sync = () => {
    if (destroyed || cleaningNodes) return;
    const state = options.getState();
    const next = state.enabled ? options.locator.sync() : null;
    if (next?.key !== target?.key || next?.player !== target?.player) {
      resetFallbackVisibility(target?.player || null);
      removePlayerMark(target?.player || null);
      cleanNodes();
      target = next;
    } else if (target && (!isConnected(target.video) || !isConnected(target.player))) {
      resetFallbackVisibility(target.player);
      removePlayerMark(target.player);
      cleanNodes();
      target = null;
    } else {
      // locator 的全屏/交互元数据可能变化但 key 不变，仍需刷新本地快照。
      target = next;
    }
    if (!target) {
      observeControlsScope(null);
      return;
    }
    observeControlsScope(controlsScope(target));
    place(target);
    if (button) setProgress(button, options.getState());
  };

  const containsInteraction = (next: VideoPlayerTarget, node: Node) =>
    controlsScope(next).contains(node) || Boolean(menu && !menu.hidden && menu.contains(node));
  const markInteraction = (event: Event, active: boolean) => {
    const element = event.target;
    if (!element || typeof (element as {tagName?: unknown}).tagName !== 'string') return;
    const selected = target;
    if (!selected || !containsInteraction(selected, element as Node)) return;
    if (activePlayers.has(selected.player) === active) return;
    if (active) activePlayers.add(selected.player);
    else activePlayers.delete(selected.player);
    sync();
  };

  const onPointerOver = (event: Event) => markInteraction(event, true);
  const onPointerMove = (event: Event) => {
    const selected = target;
    if (!selected || !isFallbackEligible(selected)) return;
    const pointer = event as PointerEvent;
    if (pointer.pointerType === 'touch' || typeof pointer.clientX !== 'number' || typeof pointer.clientY !== 'number') return;
    const inCorner = isPointInFallbackTarget(selected, pointer.clientX, pointer.clientY)
      || (fallbackRevealed && isEventInFallbackUi(event.target));
    pointerInCorner = inCorner;
    if (inCorner) {
      clearHideTimer();
      if (!fallbackRevealed && fallbackDwellTimer === undefined) {
        fallbackDwellTimer = setTimeout(() => {
          fallbackDwellTimer = undefined;
          if (!target) return;
          revealFallback(target);
        }, FALLBACK_CORNER_DWELL_MS);
      }
      return;
    }
    clearDwellTimer();
    if (fallbackRevealed && !isFallbackPinned()) scheduleFallbackHide();
  };
  const onPointerDown = (event: Event) => {
    markInteraction(event, true);
    const selected = target;
    if (!selected || !isFallbackEligible(selected)) return;
    const pointer = event as PointerEvent;
    const hasCoords = typeof pointer.clientX === 'number' && typeof pointer.clientY === 'number';
    const inCorner = isEventInFallbackUi(event.target)
      || (hasCoords && isPointInFallbackTarget(selected, pointer.clientX, pointer.clientY));
    if (pointer.pointerType === 'touch' || pointer.pointerType === 'pen') {
      if (inCorner) {
        clearDwellTimer();
        clearHideTimer();
        revealFallback(selected);
        if (!isFallbackPinned()) scheduleFallbackHide(FALLBACK_TOUCH_HIDE_MS);
      }
      return;
    }
    if (!inCorner) {
      pointerInCorner = false;
      clearDwellTimer();
      if (fallbackRevealed && !isFallbackPinned()) scheduleFallbackHide();
    }
  };
  const onPointerLeaveViewport = () => {
    pointerInCorner = false;
    clearDwellTimer();
    if (fallbackRevealed && !isFallbackPinned()) scheduleFallbackHide();
  };
  const onPointerOut = (event: Event) => {
    const related = (event as MouseEvent).relatedTarget;
    if (related && target && containsInteraction(target, related as Node)) return;
    markInteraction(event, false);
  };
  const onFocusIn = (event: Event) => markInteraction(event, true);
  const onFocusOut = (event: Event) => {
    const related = (event as FocusEvent).relatedTarget;
    if (related && target && containsInteraction(target, related as Node)) return;
    markInteraction(event, false);
  };

  document.addEventListener('pointerover', onPointerOver, true);
  document.addEventListener('pointermove', onPointerMove, {capture: true, passive: true});
  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('pointerout', onPointerOut, true);
  document.addEventListener('mouseleave', onPointerLeaveViewport);
  document.addEventListener('focusin', onFocusIn, true);
  document.addEventListener('focusout', onFocusOut, true);
  view.addEventListener?.('blur', onPointerLeaveViewport);
  // 安全区探针只在视口/全屏变化后重测；既有布局帧负责实际同步，不新增轮询或重扫定位器。
  view.addEventListener?.('resize', invalidateViewport);
  view.addEventListener?.('orientationchange', invalidateViewport);
  view.addEventListener?.('pageshow', invalidateViewport);
  subscribedViewport?.addEventListener('resize', invalidateViewport);
  subscribedViewport?.addEventListener('scroll', invalidateViewport);
  const stopFullscreen = onFullscreenChange(document, invalidateViewport);
  const unsubscribe = options.locator.subscribe((next) => {
    if (destroyed) return;
    if (next?.interacting) activePlayers.add(next.player);
    else if (next) activePlayers.delete(next.player);
    sync();
  });
  const controlsObserver = typeof MutationObserver !== 'undefined' ? new MutationObserver(records => {
    if (!target) return;
    const scope = controlsScope(target);
    // 第二视频/播放器移出会让 scope 退回 player，而变更记录仍属于旧容器；先撤回失效宿主，再按新范围过滤噪声。
    if ((ownedScope && ownedScope !== scopeForOwnedCopies(scope))
      || (host && !scope.contains(host)) || (menuHost && menuHost.parentElement !== menuHostParent(scope))
      || (fallbackHost && fallbackHost.parentElement !== scope)) {sync(); return;}
    const playerRecords = records.filter(record => scope.contains(record.target));
    if (playerRecords.length === 0) return;
    const isOwned = (node: Node) => {
      const element = node instanceof Element ? node : node.parentElement;
      return Boolean(element?.closest(OWNED_UI_SELECTOR));
    };
    // 原按钮仍在正确锚点时也可能在旁边插入无监听副本；仅检查当前局部范围，页面根仍限于持有 host。
    const addsOwnedButtonCopy = (node: Node): boolean => {
      const copyScope = scopeForOwnedCopies(scope) || host;
      if (!(node instanceof Element) || !copyScope?.contains(node)) return false;
      return (node !== button && node.matches(ownedButtonSelector))
        || Array.from(node.querySelectorAll(ownedButtonSelector)).some(copy => copy !== button);
    };
    const correctlyPlaced = button?.parentElement === host && button?.nextElementSibling === before;
    const controlSelector = [VIDEO_RIGHT_CONTROLS_SELECTOR, FULLSCREEN_CONTROL_SELECTOR,
      PICTURE_IN_PICTURE_CONTROL_SELECTOR, VIDEO_X_SETTINGS_CONTROL_SELECTOR].join(', ');
    const affectsControls = (node: Node): boolean => {
      if (!(node instanceof Element) || isOwned(node)) return false;
      if (node === host || Boolean(host && node.contains(host))) return true;
      if (node.matches(controlSelector) || node.querySelector(controlSelector)) return true;
      return Boolean(host?.contains(node) && (node.matches('button, [role="button"]')
        || node.querySelector('button, [role="button"]')));
    };
    if (playerRecords.every(record => {
      if (record.type === 'childList' && Array.from(record.addedNodes).some(addsOwnedButtonCopy)) return false;
      if (isOwned(record.target)) return true;
      if (record.type === 'attributes') return !affectsControls(record.target);
      const nodes = [...record.addedNodes, ...record.removedNodes];
      if (nodes.every(node => node.nodeType === 3)) return true;
      if (!correctlyPlaced && nodes.some(isOwned)) return false;
      return !nodes.some(affectsControls);
    })) return;
    sync();
  }) : null;
  sync();

  return {
    sync,
    syncMenuHost() {
      // 帧通知只操作仍存活的同媒体菜单；不调用 locator、按钮工厂或完整绑定同步。
      if (destroyed || !target || !menu?.isConnected || !target.player.isConnected || !playerOwnsMedia(target.player, target.video)) return;
      syncOwnedMenuHost(target, controlsScope(target));
    },
    getTarget: () => target,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      unsubscribe();
      observeControlsScope(null);
      document.removeEventListener('pointerover', onPointerOver, true);
      document.removeEventListener('pointermove', onPointerMove, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('pointerout', onPointerOut, true);
      document.removeEventListener('mouseleave', onPointerLeaveViewport);
      document.removeEventListener('focusin', onFocusIn, true);
      document.removeEventListener('focusout', onFocusOut, true);
      view.removeEventListener?.('blur', onPointerLeaveViewport);
      view.removeEventListener?.('resize', invalidateViewport);
      view.removeEventListener?.('orientationchange', invalidateViewport);
      view.removeEventListener?.('pageshow', invalidateViewport);
      subscribedViewport?.removeEventListener('resize', invalidateViewport);
      subscribedViewport?.removeEventListener('scroll', invalidateViewport);
      stopFullscreen();
      resetFallbackVisibility(target?.player || null);
      removePlayerMark(target?.player || null);
      cleanNodes();
      target = null;
    },
  };
}
