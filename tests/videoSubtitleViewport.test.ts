/**
 * @file tests/videoSubtitleViewport.test.ts
 * 文件职责：验证 X/YouTube 视频字幕按实际画面矩形定位时的 object-fit、object-position、控件安全区和 layer 坐标换算。
 * 主要内容：覆盖竖屏 contain、横屏留白、cover/none/scale-down、缩放 layer、同视频兄弟控件显隐与隔离、普通避让字幕点击穿透、临时宿主恢复和极长句滚动。
 * 模块边界：只测试视频字幕 UI 的几何契约，不启动播放器绑定、识别、翻译或浏览器运行时。
 */

import {afterEach, describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';

vi.mock('@/src/services/config/store', () => ({
  config: {
    uiLanguage: 'zh-CN',
    videoSubtitleAppearance: undefined,
    videoSubtitleDisplayMode: 'bilingual',
    videoSubtitleVisible: true,
  },
}));

import {config} from '@/src/services/config/store';
import {DEFAULT_VIDEO_SUBTITLE_APPEARANCE} from '@/src/core/config/videoSubtitleAppearance';
import {getYoutubeSubtitleControlsScope, YOUTUBE_SUBTITLE_CONTROLS_SELECTOR} from '@/src/features/video-subtitle/content/youtubeControlsScope';
import {
  applyVideoDisplayState,
  createVideoSubtitleStyle,
  getOrCreateTranslationOverlay,
  getOrCreateNormalizedCaptionOverlay,
  getOrCreateVideoSubtitleLayer,
  clearRenderedVideoTranslation,
  deactivateNormalizedVideoCaption,
  getVideoSubtitleViewport,
  installVideoSubtitleStyle,
  markVideoUi,
  removeTranslationOverlay,
  setStyleIfChanged,
  removeStyleIfPresent,
  setAttrIfChanged,
  setDataIfChanged,
  syncTranslationOverlayPosition,
  VIDEO_NORMALIZED_CAPTION_ACTIVE_CLASS,
  VIDEO_PLAYER_HOST_CLASS,
  VIDEO_PLAYER_STATUS_ATTRIBUTE,
  VIDEO_SUBTITLE_PANEL_ID,
  VIDEO_TRANSLATION_LAYER_ID,
  VIDEO_TRANSLATION_OVERLAY_ID,
} from '@/src/features/video-subtitle/content/ui';
import {findOwnedSubtitlePanel, getVisibleSubtitleControlEntries, positionMobileYoutubeSubtitle, syncSubtitleScrollHostState, VIDEO_SUBTITLE_SCROLL_HOST_ID} from '@/src/features/video-subtitle/content/subtitleControlLayout';
import {createSubtitleLayoutObserver} from '@/src/features/video-subtitle/content/subtitleLayoutObserver';
import {fitVideoSubtitleFontSize} from '@/src/features/video-subtitle/content/subtitleLayout';
import {createVideoPlayerMenu} from '@/src/features/video-subtitle/content/playerMenu';
import {createVideoSentenceLearningHost} from '@/src/features/video-subtitle/content/sentenceLearningHost';

type Rect = {left: number; top: number; width: number; height: number; right: number; bottom: number};

function rect(left: number, top: number, width: number, height: number): Rect {
  return {left, top, width, height, right: left + width, bottom: top + height};
}

function fixture(options: {
  player?: Rect;
  layer?: Rect;
  video?: Rect;
  intrinsic?: [number, number];
  offset?: [number, number];
  objectFit?: string;
  objectPosition?: string;
  clientSize?: [number, number];
} = {}) {
  config.videoSubtitleAppearance = {...DEFAULT_VIDEO_SUBTITLE_APPEARANCE};
  config.videoSubtitleDisplayMode = 'bilingual';
  config.videoSubtitleVisible = true;
  const parsed = parseHTML('<!doctype html><html><head></head><body><div class="player"><video></video></div></body></html>');
  const {document, window} = parsed;
  const player = document.querySelector<HTMLElement>('.player')!;
  const video = player.querySelector<HTMLVideoElement>('video')!;
  const layer = document.createElement('div');
  layer.id = VIDEO_TRANSLATION_LAYER_ID;
  player.appendChild(layer);
  const playerRect = options.player || rect(100, 100, 1000, 600);
  const layerRect = options.layer || playerRect;
  const videoRect = options.video || playerRect;
  const [videoWidth, videoHeight] = options.intrinsic || [1920, 1080];
  const [offsetWidth, offsetHeight] = options.offset || [videoRect.width, videoRect.height];
  Object.defineProperties(video, {
    videoWidth: {configurable: true, value: videoWidth},
    videoHeight: {configurable: true, value: videoHeight},
    offsetWidth: {configurable: true, value: offsetWidth},
    offsetHeight: {configurable: true, value: offsetHeight},
    getBoundingClientRect: {configurable: true, value: () => videoRect},
  });
  Object.defineProperty(player, 'getBoundingClientRect', {configurable: true, value: () => playerRect});
  Object.defineProperty(layer, 'getBoundingClientRect', {configurable: true, value: () => layerRect});
  const [clientWidth, clientHeight] = options.clientSize || [layerRect.width, layerRect.height];
  Object.defineProperty(layer, 'clientWidth', {configurable: true, value: clientWidth});
  Object.defineProperty(layer, 'clientHeight', {configurable: true, value: clientHeight});
  vi.stubGlobal('document', document);
  Object.defineProperty(window, 'location', {configurable: true, value: new URL('https://x.com/status/1')});
  vi.stubGlobal('window', window);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  vi.stubGlobal('HTMLVideoElement', window.HTMLVideoElement);
  vi.stubGlobal('HTMLStyleElement', window.HTMLStyleElement);
  vi.stubGlobal('getComputedStyle', (element: Element) => ({
    display: (element as HTMLElement).style.display || 'block',
    visibility: (element as HTMLElement).style.visibility || 'visible',
    opacity: (element as HTMLElement).style.opacity || '1',
    position: 'relative',
    objectFit: element === video ? options.objectFit || 'contain' : '',
    objectPosition: element === video ? options.objectPosition || '50% 50%' : '',
  }));
  player.classList.add(VIDEO_PLAYER_HOST_CLASS);
  return {document, window, player, video, layer};
}

afterEach(() => {vi.restoreAllMocks(); vi.unstubAllGlobals();});

function mobileControlFixture(resetScrollBoxOnReparent = false) {
  const f = fixture({player: rect(0, 48, 402, 226), intrinsic: [400, 300]});
  Object.defineProperty(f.window, 'location', {configurable: true, value: new URL('https://m.youtube.com/watch?v=controls')});
  f.player.id = 'movie_player'; f.player.classList.add('html5-video-player', 'ytp-mweb-player');
  const scope = f.document.createElement('div'); scope.id = 'player-container-id'; scope.className = 'player-container';
  f.player.before(scope); scope.appendChild(f.player);
  const controls = f.document.createElement('div'); controls.id = 'player-control-overlay';
  controls.style.pointerEvents = 'auto'; controls.style.position = 'absolute'; controls.style.zIndex = '6';
  scope.appendChild(controls);
  const obstacles = [
    ['player-controls-top', rect(234, 48, 144, 48)], ['player-controls-middle-core-buttons', rect(91, 133, 220, 56)],
    ['player-controls-bottom', rect(12, 200, 312, 44)], ['ytPlayerProgressBarDragContainer', rect(30, 230, 342, 44)],
  ] as const;
  for (const [className, bounds] of obstacles) {
    const node = f.document.createElement('div'); node.className = className; controls.appendChild(node);
    Object.defineProperty(node, 'getBoundingClientRect', {value: () => bounds});
  }
  // 浏览器布局端口：同一原字号短句为153×60；真实长句在窄区换成三行，压紧内距后72高；极长句高600。
  let cue: 'short' | 'long' | 'huge' = 'short';
  const overlay = getOrCreateTranslationOverlay(f.player), original = getOrCreateNormalizedCaptionOverlay(f.player);
  const panel = overlay.parentElement!;
  let scrollPosition = 0;
  f.layer.classList.add('fluent-read-video-normalized-caption-active');
  const dimensions = () => {
    const maximum = Number.parseFloat(panel.style.getPropertyValue('max-width').match(/[\d.]+/)?.[0] || '') || 277;
    const width = Math.min(maximum, cue === 'short' ? 153 : 241);
    const compact = panel.style.getPropertyValue('--fluent-read-video-subtitle-gap') === '2px';
    const full = cue === 'huge' ? 600 : cue === 'short' || width >= 241 ? 60 : compact ? 72 : 81;
    const maximumHeight = Number.parseFloat(panel.style.getPropertyValue('max-height').match(/[\d.]+/)?.[0] || '');
    return {width, full, height: Number.isFinite(maximumHeight) ? Math.min(full, maximumHeight) : full};
  };
  Object.defineProperties(panel, {
    getBoundingClientRect: {value: () => {const d = dimensions(), top = Number.parseFloat(panel.style.top);
      // 模拟真实浏览器在临时移除max-height时夹回scrollTop；布局完成后应恢复同句滚动位置。
      scrollPosition = Math.min(scrollPosition, Math.max(0, d.full - d.height));
      return rect(Number.parseFloat(panel.style.left.match(/[\d.]+/)?.[0] || '') || 0, 48 + (Number.isFinite(top) ? top : 226 - Number.parseFloat(panel.style.getPropertyValue('--fluent-read-video-subtitle-bottom').match(/[\d.]+/)?.[0] || '') - d.height), d.width, d.height);}},
    scrollHeight: {get: () => dimensions().full}, clientHeight: {get: () => dimensions().height},
    scrollTop: {get: () => scrollPosition, set: (value: number) => {const d = dimensions(); scrollPosition = Math.max(0, Math.min(value, d.full - d.height));}},
  });
  const nativeBounds = f.window.HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(f.window.HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.id === VIDEO_SUBTITLE_SCROLL_HOST_ID) return {...rect(20, 70, 402, 226), x: 20, y: 70, toJSON() {return {};}} as DOMRect;
    return nativeBounds.call(this);
  });
  const setCue = (next: typeof cue) => {
    cue = next; original.textContent = next === 'short' ? '(Audience) Good.' : next === 'long' ? 'Good morning. How are you?' : 'A very long caption '.repeat(40);
    overlay.textContent = next === 'short' ? '（观众）很好。' : next === 'long' ? '早上好。你好吗？' : '很长的字幕。'.repeat(40);
  };
  const container = f.document.createElement('div'); f.player.appendChild(container);
  const sync = () => syncTranslationOverlayPosition(container);
  if (resetScrollBoxOnReparent) {
    const append = f.window.HTMLElement.prototype.appendChild;
    // 浏览器边界：跨父节点重新建立滚动盒会丢弃原偏移，重挂前的scrollTop赋值不能保住位置。
    vi.spyOn(f.window.HTMLElement.prototype, 'appendChild').mockImplementation(function <T extends Node>(this: HTMLElement, node: T): T {
      const movedPanel = (node as Node) === panel && node.parentElement !== this;
      const result = append.call(this, node) as T;
      if (movedPanel) scrollPosition = 0;
      return result;
    });
  }
  setCue('short');
  return {...f, scope, controls, obstacles, panel, overlay, original, container, setCue, sync};
}

describe('mobile YouTube readable control avoidance', () => {
  it('菜单和学习面板关闭后在最终滚动盒恢复同句位置，跨父节点归零不能吞掉保存值', () => {
    const f = mobileControlFixture(true); f.setCue('huge'); f.sync();
    f.panel.scrollTop = 10000; expect(f.panel.scrollTop).toBe(f.panel.scrollHeight - f.panel.clientHeight);
    f.panel.scrollTop = 120; f.sync(); expect(f.panel.scrollTop).toBe(120);
    const menu = createVideoPlayerMenu('zh-CN', false); f.player.appendChild(menu); menu.hidden = false;
    f.sync(); f.sync(); expect(f.panel.parentElement).toBe(f.layer); expect(f.panel.hasAttribute('tabindex')).toBe(false);
    menu.hidden = true; f.sync();
    expect(f.panel.parentElement?.id).toBe(VIDEO_SUBTITLE_SCROLL_HOST_ID); expect(f.panel.scrollTop).toBe(120);
    f.sync(); expect(f.panel.scrollTop).toBe(120);
    const learning = createVideoSentenceLearningHost({markUi: markVideoUi, mount: () => () => {}});
    learning.open(f.player, {video: f.video, cues: [], platform: 'youtube', title: 'Learning', sourceLanguage: 'en', targetLanguage: 'zh-CN', translate: async value => value});
    f.sync(); expect(f.panel.parentElement).toBe(f.layer);
    learning.close(); f.sync(); expect(f.panel.scrollTop).toBe(120);
    f.original.textContent = 'Another long caption '.repeat(40); f.sync(); expect(f.panel.scrollTop).toBe(0);
  });

  it('控制区域跳过自有UI和零尺寸，去重父子组并限制可见障碍数', () => {
    const f = mobileControlFixture();
    const add = (className: string, bounds: Rect, owned = false) => {
      const node = f.document.createElement('div'); node.className = className + (owned ? ' fluent-read-video-ui' : '');
      Object.defineProperty(node, 'getBoundingClientRect', {value: () => bounds}); f.controls.appendChild(node);
    };
    add('player-controls-middle-core-buttons', rect(91, 133, 220, 56));
    add('player-controls-middle-core-buttons', rect(91, 133, 220, 56), true);
    add('player-controls-bottom', rect(1, 1, 0, 0));
    expect(getVisibleSubtitleControlEntries(f.player)).toHaveLength(4);
    add('player-controls-bottom', rect(91, 133, 221, 56));
    add('player-controls-bottom', rect(91, 133, 220, 57));
    for (let i = 0; i < 20; i++) add('player-controls-bottom', rect(i, 240, 10, 10));
    expect(getVisibleSubtitleControlEntries(f.player)).toHaveLength(16);
  });

  it('仅player全屏不避让未绘制的外部兄弟控件，scope全屏才将它们纳入空区与滚动宿主', () => {
    const f = mobileControlFixture();
    Object.defineProperty(f.document, 'fullscreenElement', {configurable: true, value: f.player});
    f.sync(); expect(f.panel.dataset.fluentReadSubtitleLayout).toBeUndefined();
    expect(f.panel.style.getPropertyValue('--fluent-read-video-subtitle-bottom')).toContain('12px');
    Object.defineProperty(f.document, 'fullscreenElement', {configurable: true, value: f.scope});
    f.sync(); expect(f.panel.parentElement?.id).toBe(VIDEO_SUBTITLE_SCROLL_HOST_ID); expect(f.panel.hasAttribute('tabindex')).toBe(false);
    f.setCue('huge'); f.sync();
    expect(f.panel.dataset.fluentReadSubtitleLayout).toBe('scroll');
    expect(f.document.getElementById(VIDEO_SUBTITLE_SCROLL_HOST_ID)?.parentElement).toBe(f.scope);
  });
  it('短句和长句在顶部/中部/底部控件之间完整显示，暂停也保留原字号；隐藏后回到底部中心', () => {
    const f = mobileControlFixture(); Object.defineProperty(f.video, 'paused', {value: true});
    const listen = vi.spyOn(f.panel, 'addEventListener');
    for (const cue of ['short', 'long'] as const) {
      f.setCue(cue); f.sync();
      const panel = f.panel.getBoundingClientRect();
      expect(f.panel.dataset.fluentReadSubtitleLayout).toBe('free');
      expect(f.panel.hasAttribute('tabindex')).toBe(false); expect(f.panel.scrollHeight).toBeLessThanOrEqual(panel.height);
      expect(f.panel.style.getPropertyValue('--fluent-read-video-subtitle-font-size')).toBe('16px');
      for (const [, obstacle] of f.obstacles) expect(panel.right <= obstacle.left || panel.left >= obstacle.right || panel.bottom <= obstacle.top || panel.top >= obstacle.bottom).toBe(true);
      expect(panel.left).toBeGreaterThanOrEqual(50); expect(panel.right).toBeLessThanOrEqual(351.5);
      const host = f.document.getElementById(VIDEO_SUBTITLE_SCROLL_HOST_ID)!;
      expect(host.parentElement).toBe(f.scope); expect(f.panel.parentElement).toBe(host); expect(f.layer.parentElement).toBe(f.player);
      expect(host.style.getPropertyValue('clip-path')).toBe(f.layer.style.getPropertyValue('clip-path'));
      expect(f.panel.hasAttribute('data-fluent-read-subtitle-scrollable')).toBe(false); expect(f.panel.hasAttribute('role')).toBe(false);
    }
    expect(listen).not.toHaveBeenCalled();
    const reachedScope = vi.fn(); f.scope.addEventListener('click', reachedScope);
    const click = new f.window.Event('click', {bubbles: true, cancelable: true}); f.panel.dispatchEvent(click);
    expect(reachedScope).toHaveBeenCalledOnce(); expect(click.defaultPrevented).toBe(false);
    f.controls.hidden = true; f.sync();
    expect(f.document.getElementById(VIDEO_SUBTITLE_SCROLL_HOST_ID)).toBeNull(); expect(f.panel.parentElement).toBe(f.layer);
    expect(f.panel.dataset.fluentReadSubtitleLayout).toBeUndefined(); expect(f.panel.style.top).toBe('auto');
    expect(f.panel.style.getPropertyValue('--fluent-read-video-subtitle-bottom')).toBe('12px');
    expect(f.panel.style.getPropertyValue('--fluent-read-video-subtitle-padding')).toBeUndefined();
    expect(f.panel.style.getPropertyValue('--fluent-read-video-subtitle-gap')).toBeUndefined();
    // 直接 5 参调用兼容路径（不传预测量控件和 layerRect）仍正确完成碰撞避让。
    f.controls.hidden = false;
    expect(positionMobileYoutubeSubtitle(f.panel, f.player, f.layer, {left: 50, top: 0, width: 301.5, height: 226}, 277)).toBe(true);
  });

  it('仅内部可见控件、隐藏或画面外的外部控件不会提升普通字幕，同矩形的外部可见控件仍被识别', () => {
    const f = mobileControlFixture(); f.player.appendChild(f.controls);
    const outside = f.document.createElement('div'); outside.className = 'player-controls-middle-core-buttons'; f.scope.appendChild(outside);
    let bounds = rect(91, 133, 220, 56);
    Object.defineProperty(outside, 'getBoundingClientRect', {value: () => bounds});
    outside.hidden = true; f.sync();
    expect(f.panel.dataset.fluentReadSubtitleLayout).toBe('free'); expect(f.panel.parentElement).toBe(f.layer);
    outside.hidden = false; bounds = rect(91, 500, 220, 56); f.sync(); expect(f.panel.parentElement).toBe(f.layer);
    // 内部重复与外部重复都保留几何去重；外部代表不能被内部先出现的同矩形吞掉。
    const inside = outside.cloneNode() as HTMLElement; f.controls.appendChild(inside);
    Object.defineProperty(inside, 'getBoundingClientRect', {value: () => rect(91, 133, 220, 56)});
    bounds = rect(91, 133, 220, 56); f.sync();
    expect(getVisibleSubtitleControlEntries(f.player)).toHaveLength(4);
    expect(f.panel.parentElement?.id).toBe(VIDEO_SUBTITLE_SCROLL_HOST_ID);
    outside.hidden = true; f.sync(); expect(f.panel.parentElement).toBe(f.layer); expect(f.document.getElementById(VIDEO_SUBTITLE_SCROLL_HOST_ID)).toBeNull();
  });

  it('普通宿主复用唯一面板和显示模式，free与scroll切换、菜单、手动位置和Off沿用原清理', () => {
    const f = mobileControlFixture(); f.sync();
    const host = f.document.getElementById(VIDEO_SUBTITLE_SCROLL_HOST_ID)!;
    for (const mode of ['translation-only', 'original-only', 'bilingual'] as const) {
      config.videoSubtitleDisplayMode = mode; applyVideoDisplayState(f.container);
      expect(host.classList.contains('fluent-read-video-display-translation-only')).toBe(mode === 'translation-only');
      expect(host.classList.contains('fluent-read-video-display-original-only')).toBe(mode === 'original-only');
    }
    f.setCue('huge'); f.sync(); expect(f.panel.getAttribute('tabindex')).toBe('0'); expect(f.panel.parentElement).toBe(host);
    f.setCue('long'); f.sync(); expect(f.panel.hasAttribute('tabindex')).toBe(false); expect(f.panel.parentElement).toBe(host);
    expect(f.panel.hasAttribute('data-fluent-read-subtitle-scrollable')).toBe(false);
    expect(getOrCreateTranslationOverlay(f.player)).toBe(f.overlay); expect(f.document.querySelectorAll('#' + VIDEO_SUBTITLE_PANEL_ID)).toHaveLength(1);
    // 此处消费真实菜单节点及布局接口；入口事件的公共runtime回归在独立测试文件中。
    const menu = createVideoPlayerMenu('zh-CN', false); f.player.appendChild(menu); menu.hidden = false; f.sync();
    expect(f.panel.parentElement).toBe(f.layer); expect(host.isConnected).toBe(false);
    menu.hidden = true; f.sync(); expect(f.panel.parentElement?.id).toBe(VIDEO_SUBTITLE_SCROLL_HOST_ID);
    config.videoSubtitleAppearance = {...DEFAULT_VIDEO_SUBTITLE_APPEARANCE, position: 'top'}; f.sync();
    expect(f.panel.parentElement).toBe(f.layer); expect(f.document.getElementById(VIDEO_SUBTITLE_SCROLL_HOST_ID)).toBeNull();
    config.videoSubtitleAppearance = {...DEFAULT_VIDEO_SUBTITLE_APPEARANCE}; f.sync();
    const enabled = config.videoTranslationEnabled; config.videoTranslationEnabled = false; applyVideoDisplayState(f.container); config.videoTranslationEnabled = enabled;
    expect(f.panel.parentElement).toBe(f.layer); expect(f.document.getElementById(VIDEO_SUBTITLE_SCROLL_HOST_ID)).toBeNull();
    removeTranslationOverlay(); expect(f.panel.isConnected).toBe(false);
  });

  it('极长句使用同scope遮罩之上的唯一自有host，保留模式、原字号及周期滚动位置', () => {
    const f = mobileControlFixture(); f.setCue('huge'); f.sync();
    const host = f.document.getElementById(VIDEO_SUBTITLE_SCROLL_HOST_ID)!;
    expect(host.parentElement).toBe(f.scope); expect(host.previousElementSibling).toBe(f.controls);
    expect(f.layer.parentElement).toBe(f.player); expect(f.panel.parentElement).toBe(host);
    expect(host.style.transform).toBe('translate(-20px, -22px) scale(1, 1)');
    expect(host.style.getPropertyValue('clip-path')).toBe(f.layer.style.getPropertyValue('clip-path'));
    expect(f.panel.getAttribute('tabindex')).toBe('0'); expect(f.panel.getAttribute('role')).toBe('region');
    expect(f.panel.style.getPropertyValue('--fluent-read-video-subtitle-font-size')).toBe('16px');
    expect(getOrCreateTranslationOverlay(f.player)).toBe(f.overlay);
    expect(getOrCreateNormalizedCaptionOverlay(f.player)).toBe(f.original);
    expect(f.document.querySelectorAll(`#${VIDEO_SUBTITLE_PANEL_ID}`)).toHaveLength(1);
    f.panel.scrollTop = 120; f.sync(); expect(f.panel.scrollTop).toBe(120);
    f.overlay.textContent += '译文渐进更新'; f.sync(); expect(f.panel.scrollTop).toBe(120);
    f.original.textContent = 'A different long sentence '.repeat(40); f.sync(); expect(f.panel.scrollTop).toBe(0);
    for (const mode of ['translation-only', 'original-only', 'bilingual'] as const) {
      config.videoSubtitleDisplayMode = mode; applyVideoDisplayState(f.container);
      expect(host.classList.contains('fluent-read-video-display-translation-only')).toBe(mode === 'translation-only');
      expect(host.classList.contains('fluent-read-video-display-original-only')).toBe(mode === 'original-only');
    }
    deactivateNormalizedVideoCaption(f.document);
    expect(host.classList.contains('fluent-read-video-normalized-caption-active')).toBe(false);
    config.videoSubtitleVisible = false; applyVideoDisplayState(f.container);
    expect(f.panel.parentElement).toBe(f.layer); expect(host.isConnected).toBe(false);
    expect(f.panel.hasAttribute('tabindex')).toBe(false);
  });

  it('临时host随同视频scope重绑，layer被替换时采用原panel且不造同ID副本', () => {
    const f = mobileControlFixture();
    const foreignLayer = f.document.createElement('div');
    expect(findOwnedSubtitlePanel(foreignLayer, VIDEO_SUBTITLE_PANEL_ID)).toBeNull(); expect(f.panel.parentElement).toBe(f.layer);
    f.setCue('huge'); f.sync();
    const oldHost = f.panel.parentElement!;
    f.scope.id = 'old-container';
    const next = f.document.createElement('div'); next.id = 'player-container-id'; next.className = 'player-container';
    f.scope.after(next); next.append(f.player, f.controls); f.sync();
    expect(oldHost.isConnected).toBe(false); expect(f.panel.parentElement?.parentElement).toBe(next);
    f.layer.remove(); getOrCreateTranslationOverlay(f.player);
    expect(f.document.querySelectorAll(`#${VIDEO_SUBTITLE_PANEL_ID}`)).toHaveLength(1);
    expect(f.document.getElementById(VIDEO_SUBTITLE_PANEL_ID)).toBe(f.panel);
    expect(f.document.getElementById(VIDEO_SUBTITLE_SCROLL_HOST_ID)).toBeNull();
  });

  it('控件占满画面而没有可读空区时撤回已有滚动host，不留下空卡片或临时交互', () => {
    const f = mobileControlFixture(); f.setCue('huge'); f.sync();
    expect(f.document.getElementById(VIDEO_SUBTITLE_SCROLL_HOST_ID)).not.toBeNull();
    const covering = f.document.createElement('div'); covering.className = 'player-controls-top'; f.controls.appendChild(covering);
    Object.defineProperty(covering, 'getBoundingClientRect', {value: () => rect(0, 48, 402, 226)});
    f.sync();
    expect(f.document.getElementById(VIDEO_SUBTITLE_SCROLL_HOST_ID)).toBeNull(); expect(f.panel.parentElement).toBe(f.layer);
    expect(f.panel.hasAttribute('tabindex')).toBe(false); expect(f.panel.dataset.fluentReadSubtitleLayout).toBeUndefined();
    expect(f.original.textContent).toContain('A very long caption');
  });

  it('全屏只含player时在原layer滚动；不可测宿主不残留，自有显示状态清空也能释放交互', () => {
    const f = mobileControlFixture(); f.player.appendChild(f.controls); f.setCue('huge');
    Object.defineProperty(f.document, 'fullscreenElement', {configurable: true, value: f.player}); f.sync();
    expect(f.panel.parentElement).toBe(f.layer); expect(f.panel.getAttribute('tabindex')).toBe('0');
    Object.defineProperty(f.document, 'fullscreenElement', {configurable: true, value: null}); f.scope.appendChild(f.controls);
    Object.defineProperty(f.layer, 'clientWidth', {configurable: true, value: 0}); Object.defineProperty(f.layer, 'clientHeight', {configurable: true, value: 0}); f.sync();
    expect(f.document.getElementById(VIDEO_SUBTITLE_SCROLL_HOST_ID)).not.toBeNull();
    vi.mocked(f.window.HTMLElement.prototype.getBoundingClientRect).mockReturnValue({...rect(0, 0, 0, 0), x: 0, y: 0, toJSON() {return {};}} as DOMRect);
    f.sync(); expect(f.document.getElementById(VIDEO_SUBTITLE_SCROLL_HOST_ID)).toBeNull(); expect(f.panel.parentElement).toBe(f.layer);
    clearRenderedVideoTranslation(f.document); f.original.textContent = ''; config.videoSubtitleVisible = false; applyVideoDisplayState(f.container);
    expect(f.panel.hasAttribute('tabindex')).toBe(false);
  });

  it('重挂滚动卡片时保留其内部原文节点的焦点与原有 tabindex', () => {
    const f=mobileControlFixture();f.setCue('huge');f.sync();
    const target=f.original;target.tabIndex=0;
    let active:Element=target;
    Object.defineProperty(f.document,'activeElement',{configurable:true,get:()=>active});
    const focus=vi.spyOn(target,'focus').mockImplementation(()=>{active=target;});
    const append=f.layer.appendChild.bind(f.layer);
    Object.defineProperty(f.layer,'appendChild',{value:(node:Node)=>{if(node===f.panel)active=f.document.body;return append(node);}});
    f.controls.hidden=true;f.sync();
    expect(focus).toHaveBeenCalledWith({preventScroll:true});expect(f.document.activeElement).toBe(target);
    expect(target.getAttribute('tabindex')).toBe('0');expect(f.panel.hasAttribute('tabindex')).toBe(false);
  });

  it('退出滚动host只保留卡片原有焦点，不自动聚焦；按压中的Space尾事件仍由该卡片消费', () => {
    const f = mobileControlFixture(); f.setCue('huge'); f.sync();
    let active: Element = f.document.body;
    Object.defineProperty(f.document, 'activeElement', {configurable: true, get: () => active});
    const focus = vi.spyOn(f.panel, 'focus').mockImplementation(() => {active = f.panel;});
    const append = f.layer.appendChild.bind(f.layer);
    Object.defineProperty(f.layer, 'appendChild', {value: (node: Node) => {if (node === f.panel && active === f.panel) active = f.document.body; return append(node);}});
    f.controls.hidden = true; f.sync(); expect(focus).not.toHaveBeenCalled();
    f.controls.hidden = false; f.sync(); f.panel.focus();
    const space = new f.window.Event('keydown', {bubbles: true, cancelable: true}); Object.defineProperty(space, 'key', {value: ' '}); f.panel.dispatchEvent(space);
    f.controls.hidden = true; f.sync();
    expect(f.document.activeElement).toBe(f.panel); expect(f.panel.hasAttribute('tabindex')).toBe(false);
    const play = vi.fn(); f.scope.addEventListener('keyup', play);
    const up = new f.window.Event('keyup', {bubbles: true}); Object.defineProperty(up, 'key', {value: ' '}); f.document.activeElement!.dispatchEvent(up);
    expect(play).not.toHaveBeenCalled();
  });

  it('滚动键实际改变卡片位置，Tab/触摸保留原生默认动作，尾随事件不会冒泡启动宿主', () => {
    const f = mobileControlFixture(); f.setCue('huge'); f.sync();
    const hostPlay = vi.fn(); f.scope.addEventListener('click', hostPlay); f.scope.addEventListener('keydown', hostPlay); f.scope.addEventListener('keyup', hostPlay);
    const key = (type: string, value: string, shiftKey = false) => {const event = new f.window.Event(type, {bubbles: true, cancelable: true}); Object.defineProperties(event, {key: {value}, shiftKey: {value: shiftKey}}); f.panel.dispatchEvent(event); return event;};
    expect(key('keydown', 'ArrowDown').defaultPrevented).toBe(true); expect(f.panel.scrollTop).toBe(40);
    key('keyup', 'ArrowDown'); key('keydown', 'End'); expect(f.panel.scrollTop).toBe(f.panel.scrollHeight - f.panel.clientHeight);
    key('keydown', 'Home'); expect(f.panel.scrollTop).toBe(0); key('keydown', ' '); expect(f.panel.scrollTop).toBeGreaterThan(0);
    key('keydown', 'ArrowUp'); key('keydown', 'PageDown'); key('keydown', 'PageUp'); key('keydown', ' ', true);
    expect(key('keydown', 'Enter').defaultPrevented).toBe(true);
    expect(key('keydown', 'Tab').defaultPrevented).toBe(false); expect(key('keydown', 'Escape').defaultPrevented).toBe(false);
    key('keydown', 'k'); key('keyup', 'k'); expect(hostPlay).not.toHaveBeenCalled();
    const touch = new f.window.Event('touchstart', {bubbles: true, cancelable: true}); f.panel.dispatchEvent(touch); expect(touch.defaultPrevented).toBe(false);
    f.controls.hidden = true; f.sync();
    const end = new f.window.Event('touchend', {bubbles: true, cancelable: true}); f.panel.dispatchEvent(end); expect(end.defaultPrevented).toBe(false);
    f.panel.dispatchEvent(new f.window.Event('click', {bubbles: true})); key('keyup', ' '); expect(hostPlay).not.toHaveBeenCalled();
    expect(f.panel.hasAttribute('tabindex')).toBe(false); expect(f.document.getElementById(VIDEO_SUBTITLE_SCROLL_HOST_ID)).toBeNull();
    key('keydown', 'z'); expect(hostPlay).toHaveBeenCalledOnce();
    const outsideWheel = vi.fn(); f.scope.addEventListener('wheel', outsideWheel); f.panel.dispatchEvent(new f.window.Event('wheel', {bubbles: true})); expect(outsideWheel).toHaveBeenCalledOnce();
    f.controls.hidden = false; f.sync(); config.videoSubtitleAppearance = {...DEFAULT_VIDEO_SUBTITLE_APPEARANCE, position: 'top'}; f.sync();
    expect(f.panel.hasAttribute('tabindex')).toBe(false); expect(f.document.getElementById(VIDEO_SUBTITLE_SCROLL_HOST_ID)).toBeNull();
    config.videoSubtitleAppearance = {...DEFAULT_VIDEO_SUBTITLE_APPEARANCE}; f.sync(); clearRenderedVideoTranslation(f.document);
    expect(f.panel.hasAttribute('tabindex')).toBe(false);
    f.setCue('huge'); f.sync(); const other = f.document.createElement('div'); f.document.body.appendChild(other); getOrCreateVideoSubtitleLayer(other);
    expect(f.panel.parentElement).toBe(f.layer); expect(f.panel.hasAttribute('tabindex')).toBe(false);
    removeTranslationOverlay(); expect(f.document.getElementById(VIDEO_SUBTITLE_SCROLL_HOST_ID)).toBeNull();
  });
});

describe('desktop subtitle geometry during menu interaction', () => {
  it('centers the normalized panel once without measuring unused native rows', () => {
    const {document, window, player, layer} = fixture({intrinsic: [1000, 600]});
    Object.defineProperty(window, 'location', {configurable: true, value: new URL('https://www.youtube.com/watch?v=desktop')});
    const caption = document.createElement('div');
    caption.innerHTML = '<span class="ytp-caption-segment">A native subtitle</span>';
    player.appendChild(caption);
    const nativeRect = vi.fn(() => rect(400, 520, 200, 30));
    Object.defineProperty(caption.firstElementChild!, 'getBoundingClientRect', {value: nativeRect});
    getOrCreateTranslationOverlay(player).textContent = 'Translated subtitle';
    const panel = document.getElementById(VIDEO_SUBTITLE_PANEL_ID)!;
    const panelRect = vi.fn(() => rect(400, 400, 200, 45));
    Object.defineProperty(panel, 'getBoundingClientRect', {value: panelRect});
    layer.classList.add(VIDEO_NORMALIZED_CAPTION_ACTIVE_CLASS);

    syncTranslationOverlayPosition(caption);
    expect({panelReads: panelRect.mock.calls.length, nativeReads: nativeRect.mock.calls.length})
      .toEqual({panelReads: 1, nativeReads: 0});
    expect(panel.style.left).toBe('400px');

    layer.classList.remove(VIDEO_NORMALIZED_CAPTION_ACTIVE_CLASS);
    syncTranslationOverlayPosition(caption);
    expect(nativeRect).toHaveBeenCalledOnce();
    expect(panel.style.getPropertyValue('--fluent-read-video-subtitle-bottom')).toBe('188px');
  });
  it.each([
    {name: 'windowed bottom', width: 960, scale: 1, fullscreen: false, position: 'bottom'},
    {name: 'fullscreen bottom', width: 1920, scale: 1, fullscreen: true, position: 'bottom'},
    {name: 'scaled fullscreen center', width: 1280, scale: 1.5, fullscreen: true, position: 'center'},
    {name: '640px threshold top', width: 640, scale: 1, fullscreen: false, position: 'top'},
    {name: '639px below threshold', width: 639, scale: 1, fullscreen: false, position: 'bottom'},
  ] as const)('keeps short and long captions fixed in $name when the menu opens, grows and closes', scenario => {
    const {width, scale, position, fullscreen} = scenario;
    const height = width * 9 / 16;
    const painted = rect(20, 30, width * scale, height * scale);
    const f = fixture({player: painted, layer: painted, video: painted,
      clientSize: [width, height], offset: [width, height]});
    Object.defineProperty(f.window, 'location', {configurable: true, value: new URL('https://www.youtube.com/watch?v=stable-caption')});
    if (fullscreen) Object.defineProperty(f.document, 'fullscreenElement', {value: f.player});
    config.videoSubtitleAppearance = {...DEFAULT_VIDEO_SUBTITLE_APPEARANCE, position};
    const overlay = getOrCreateTranslationOverlay(f.player);
    const original = getOrCreateNormalizedCaptionOverlay(f.player);
    const panel = overlay.parentElement!;
    const container = f.document.createElement('div'); f.player.appendChild(container);
    const menu = createVideoPlayerMenu('zh-CN', false); f.player.appendChild(menu);
    let menuWidth = 280, longCue = false;
    Object.defineProperty(menu, 'getBoundingClientRect', {value: () => rect(20 + (width - menuWidth) * scale, 30, menuWidth * scale, 200 * scale)});
    // 浏览器测量边界：长句按可用宽度换行，返回缩放后的外接矩形和未缩放滚动高度。
    const measure = () => {
      const maximum = Number.parseFloat(panel.style.maxWidth.match(/[\d.]+/)?.[0] || '') || width;
      const natural = longCue ? width * 1.8 : 280;
      const measuredWidth = Math.min(natural, maximum);
      const font = Number.parseFloat(panel.style.getPropertyValue('--fluent-read-video-subtitle-font-size')) || 16;
      return {width: measuredWidth, height: Math.ceil(natural / measuredWidth) * font * 2.7 + 16};
    };
    Object.defineProperties(panel, {
      getBoundingClientRect: {value: () => {const size = measure(); return rect(20, 30, size.width * scale, size.height * scale);}},
      scrollHeight: {get: () => measure().height},
    });
    const geometry = () => ({left: panel.style.left, maxWidth: panel.style.maxWidth, top: panel.style.top,
      bottom: panel.style.bottom, bottomOffset: panel.style.getPropertyValue('--fluent-read-video-subtitle-bottom'),
      font: panel.style.getPropertyValue('--fluent-read-video-subtitle-font-size'), transform: panel.style.transform});
    for (const cue of ['short', 'long'] as const) {
      longCue = cue === 'long';
      original.textContent = longCue ? 'A longer original caption with enough text to wrap. '.repeat(6) : 'A short caption.';
      overlay.textContent = longCue ? '菜单展开时，长字幕也应保留原来的位置与宽度。'.repeat(6) : '短字幕。';
      menu.hidden = true; syncTranslationOverlayPosition(container);
      const before = geometry();
      for (const nextWidth of [280, 440]) {
        menuWidth = nextWidth; menu.hidden = false;
        syncTranslationOverlayPosition(container);
        expect(geometry(), `${cue} caption with ${nextWidth}px menu`).toEqual(before);
      }
      menu.hidden = true; syncTranslationOverlayPosition(container);
      expect(geometry(), `${cue} caption after closing menu`).toEqual(before);
    }
  });
});

describe('X video subtitle viewport', () => {
  it('finds the centered painted portrait area for contain', () => {
    const {player, layer} = fixture({intrinsic: [1080, 1920], objectFit: 'contain'});
    expect(getVideoSubtitleViewport(player, layer)).toMatchObject({
      left: 331.25,
      top: 0,
      width: 337.5,
      height: 600,
      right: 331.25,
      bottom: 0,
    });
  });

  it('honors non-centered video geometry and object-position percentages', () => {
    const {player, layer} = fixture({intrinsic: [1080, 1920], objectFit: 'contain', objectPosition: '0% 100%'});
    expect(getVideoSubtitleViewport(player, layer)).toMatchObject({left: 0, top: 0, width: 337.5, height: 600, right: 662.5, bottom: 0});
  });

  it('handles horizontal contain letterboxing and pixel object-position', () => {
    const {player, layer} = fixture({intrinsic: [1920, 1080], objectFit: 'contain', objectPosition: '50px 25px'});
    expect(getVideoSubtitleViewport(player, layer)).toMatchObject({left: 50, top: 25, width: 950, height: 562.5, right: 0, bottom: 12.5});
  });

  it.each([
    ['fill', [0, 0, 1000, 600]],
    ['cover', [0, 0, 1000, 600]],
    ['none', [0, 0, 1000, 600]],
    ['scale-down', [331.25, 0, 337.5, 600]],
  ] as const)('supports object-fit %s', (objectFit, expected) => {
    const {player, layer} = fixture({intrinsic: [1080, 1920], objectFit});
    const viewport = getVideoSubtitleViewport(player, layer)!;
    expect([viewport.left, viewport.top, viewport.width, viewport.height]).toEqual(expected);
  });

  it.each([
    ['calc(100% - 10px) calc(100% - 5px)', 890, 495, 10, 5],
    ['calc(100% - 10px) 7px', 890, 7, 10, 493],
    ['12px calc(100% - 5px)', 12, 495, 888, 5],
    ['12px 7px', 12, 7, 888, 493],
    ['calc(25% + 12px) calc(50% - 3px)', 237, 247, 663, 253],
  ])('uses the browser computed edge offsets %s without splitting calc whitespace', (objectPosition, left, top, right, bottom) => {
    // Edge 实测四值 object-position 的 computed style 为 calc(100% - Npx)，详见 release-dom-probes.json。
    const {player, layer} = fixture({intrinsic: [100, 100], objectFit: 'none', objectPosition});
    expect(getVideoSubtitleViewport(player, layer)).toMatchObject({left, top, width: 100, height: 100, right, bottom});
  });

  it('scales computed edge pixel offsets with the transformed video element', () => {
    const {player, layer} = fixture({intrinsic: [100, 100], offset: [500, 300], objectFit: 'none', objectPosition: 'calc(100% - 10px) calc(100% - 5px)'});
    expect(getVideoSubtitleViewport(player, layer)).toMatchObject({left: 780, top: 390, width: 200, height: 200, right: 20, bottom: 10});
  });

  it('converts viewport geometry into a scaled layer that is not the player', () => {
    const {player, layer} = fixture({
      player: rect(100, 100, 1000, 600),
      layer: rect(200, 150, 500, 300),
      video: rect(100, 100, 1000, 600),
      intrinsic: [1920, 1080],
      objectFit: 'contain',
    });
    expect(getVideoSubtitleViewport(player, layer)).toMatchObject({left: 0, top: 0, width: 500, height: 300, right: 0, bottom: 0});
  });

  it('uses the layer client coordinate scale instead of assuming its rect is unscaled', () => {
    const {player, layer} = fixture({
      player: rect(100, 100, 1000, 600),
      layer: rect(200, 150, 500, 300),
      clientSize: [400, 240],
      video: rect(100, 100, 1000, 600),
      intrinsic: [1920, 1080],
      objectFit: 'contain',
    });
    expect(getVideoSubtitleViewport(player, layer)).toMatchObject({left: 0, top: 0, width: 400, height: 240, right: 0, bottom: 0});
  });

  it('keeps a layer larger than the player anchored to the absolute video intersection', () => {
    const {player, layer} = fixture({
      player: rect(300, 200, 400, 300),
      layer: rect(200, 100, 800, 600),
      video: rect(300, 200, 400, 300),
      intrinsic: [1920, 1080],
      objectFit: 'contain',
    });
    expect(getVideoSubtitleViewport(player, layer)).toMatchObject({left: 100, top: 137.5, width: 400, height: 225, right: 300, bottom: 237.5});
  });

  it('returns null for missing metadata, zero geometry, or no painted intersection', () => {
    const missing = fixture({intrinsic: [0, 0]});
    expect(getVideoSubtitleViewport(missing.player, missing.layer)).toMatchObject({left: 0, top: 0, width: 1000, height: 600});
    const zero = fixture({video: rect(0, 0, 0, 0)});
    expect(getVideoSubtitleViewport(zero.player, zero.layer)).toBeNull();
    const outside = fixture({layer: rect(2000, 2000, 100, 100)});
    expect(getVideoSubtitleViewport(outside.player, outside.layer)?.width).toBe(0);
  });

  it('keeps a very narrow viewport usable instead of imposing a 160px minimum', () => {
    const {player, layer} = fixture({player: rect(0, 0, 120, 600), layer: rect(0, 0, 120, 600), video: rect(0, 0, 120, 600), intrinsic: [1080, 1920]});
    const viewport = getVideoSubtitleViewport(player, layer)!;
    expect(viewport.width).toBe(120);
  });

  it('syncs X panel limits and position to the actual viewport', () => {
    const {document, layer} = fixture({intrinsic: [1080, 1920], objectFit: 'contain'});
    const panel = document.createElement('div');
    panel.id = VIDEO_SUBTITLE_PANEL_ID;
    const overlay = document.createElement('div');
    overlay.id = VIDEO_TRANSLATION_OVERLAY_ID;
    overlay.textContent = 'translated';
    panel.appendChild(overlay);
    layer.appendChild(panel);
    installVideoSubtitleStyle();
    const caption = document.createElement('div');
    document.body.appendChild(caption);
    syncTranslationOverlayPosition(caption);
    expect(panel.style.maxWidth).toBe('313.5px');
    expect(panel.style.left).toBe('500px');
    expect(panel.style.bottom).toBe('var(--fluent-read-video-subtitle-bottom)');
    expect(layer.style.clipPath).toContain('inset(0px 331.25px 0px 331.25px)');
  });

  it('does not reserve a bottom inset for a visible controls row outside the video horizontally', () => {
    const {document, player, layer} = fixture({intrinsic: [1080, 1920], objectFit: 'contain'});
    const controls = document.createElement('div');
    controls.innerHTML = '<button aria-label="Settings"></button><button>Play</button>';
    Object.defineProperty(controls, 'getBoundingClientRect', {configurable: true, value: () => rect(900, 628, 180, 44)});
    player.appendChild(controls);
    expect(getVideoSubtitleViewport(player, layer)?.controlsInset).toBe(12);
  });

  it('uses the real painted viewport for controls inside player but outside a portrait video', () => {
    const {document, player, layer} = fixture({intrinsic: [1080, 1920], objectFit: 'contain'});
    const controls = document.createElement('div');
    controls.innerHTML = '<button aria-label="Settings"></button><button>Play</button>';
    Object.defineProperty(controls, 'getBoundingClientRect', {configurable: true, value: () => rect(900, 628, 180, 44)});
    player.appendChild(controls);
    const viewport = getVideoSubtitleViewport(player, layer)!;
    expect(viewport.controlsInset).toBe(12);
  });

  it('anchors top, center, and bottom modes to the computed viewport', () => {
    const modes = [
      ['top', '12px', 'auto', 'none'],
      ['center', '300px', 'auto', 'translateY(-50%)'],
      ['bottom', 'auto', 'var(--fluent-read-video-subtitle-bottom)', 'none'],
    ] as const;
    for (const [position, top, bottom, transform] of modes) {
      const {document, layer} = fixture({intrinsic: [1080, 1920], objectFit: 'contain'});
      config.videoSubtitleAppearance = {...DEFAULT_VIDEO_SUBTITLE_APPEARANCE, position, autoBottom: false, bottomOffset: 0};
      const panel = document.createElement('div');
      panel.id = VIDEO_SUBTITLE_PANEL_ID;
      const overlay = document.createElement('div');
      overlay.id = VIDEO_TRANSLATION_OVERLAY_ID;
      overlay.textContent = 'translated';
      panel.appendChild(overlay);
      layer.appendChild(panel);
      const caption = document.createElement('div');
      document.body.appendChild(caption);
      syncTranslationOverlayPosition(caption);
      expect(panel.style.top).toBe(top);
      expect(panel.style.bottom).toBe(bottom);
      expect(panel.style.transform).toBe(transform);
      panel.remove();
      caption.remove();
    }
  });

  it('hides the layer and removes owned overlays cleanly', () => {
    const {document, layer} = fixture();
    const panel = document.createElement('div');
    panel.id = VIDEO_SUBTITLE_PANEL_ID;
    const overlay = document.createElement('div');
    overlay.id = VIDEO_TRANSLATION_OVERLAY_ID;
    panel.appendChild(overlay);
    layer.appendChild(panel);
    const caption = document.createElement('div');
    config.videoSubtitleVisible = false;
    applyVideoDisplayState(caption);
    expect(layer.classList.contains('fluent-read-video-display-hidden')).toBe(true);
    removeTranslationOverlay();
    expect(document.getElementById(VIDEO_TRANSLATION_LAYER_ID)).toBeNull();
    expect(document.getElementById(VIDEO_TRANSLATION_OVERLAY_ID)).toBeNull();
  });
  it('anchors compact YouTube bilingual captions 12px above the painted video instead of reserving desktop 52px', () => {
    const {document, window, layer} = fixture({player: rect(0, 0, 390, 300), intrinsic: [1920, 1080]});
    Object.defineProperty(window, 'location', {configurable: true, value: new URL('https://m.youtube.com/watch?v=mobile')});
    const panel = document.createElement('div'); panel.id = VIDEO_SUBTITLE_PANEL_ID;
    const overlay = document.createElement('div'); overlay.id = VIDEO_TRANSLATION_OVERLAY_ID; overlay.textContent = '双语字幕';
    panel.appendChild(overlay); layer.appendChild(panel);
    const container = document.createElement('div'); document.body.appendChild(container);
    syncTranslationOverlayPosition(container);
    // 390×300 容器中 16:9 画面高度 219.375，底部留白 40.3125；仅保留 12px 画内安全距。
    expect(panel.style.getPropertyValue('--fluent-read-video-subtitle-bottom')).toBe('52.3125px');
    expect(panel.style.top).toBe('auto');
    expect(panel.style.maxWidth).toBe('366px');
  });

  it('moves compact YouTube captions above visible controls and back down when controls hide', () => {
    const {document, window, player, layer} = fixture({player: rect(0, 0, 390, 219.375), intrinsic: [1920, 1080]});
    Object.defineProperty(window, 'location', {configurable: true, value: new URL('https://m.youtube.com/watch?v=mobile')});
    const panel = document.createElement('div'); panel.id = VIDEO_SUBTITLE_PANEL_ID;
    const overlay = document.createElement('div'); overlay.id = VIDEO_TRANSLATION_OVERLAY_ID; overlay.textContent = '双语字幕';
    panel.appendChild(overlay); layer.appendChild(panel);
    const controls = document.createElement('div'); controls.className = 'ytp-right-controls';
    Object.defineProperty(controls, 'getBoundingClientRect', {value: () => rect(250, 179.375, 120, 32)});
    player.appendChild(controls);
    const container = document.createElement('div'); document.body.appendChild(container);
    syncTranslationOverlayPosition(container);
    expect(panel.style.getPropertyValue('--fluent-read-video-subtitle-bottom')).toBe('48px');
    controls.style.opacity = '0'; syncTranslationOverlayPosition(container);
    expect(panel.style.getPropertyValue('--fluent-read-video-subtitle-bottom')).toBe('12px');
  });

  it('avoids mobile YouTube sibling bottom controls inside the verified single-video container', () => {
    // 真实 iOS Safari DOM 的所有权与几何：402×226 播放器、居中 4:3 画面、播放器外的左右底控。
    const {document, window, player, video, layer} = fixture({player: rect(0, 48, 402, 226), intrinsic: [400, 300]});
    Object.defineProperty(window, 'location', {configurable: true, value: new URL('https://m.youtube.com/watch?v=mobile')});
    player.id = 'movie_player'; player.classList.add('html5-video-player', 'ytp-mweb-player');
    const scope = document.createElement('div'); scope.id = 'player-container-id'; scope.className = 'player-container sticky-player';
    player.before(scope); scope.appendChild(player);
    const root = document.createElement('ytm-custom-control');
    root.innerHTML = '<ytm-watch-player-controls><div id="player-control-overlay"><div class="player-controls-content"><div class="player-controls-bottom player-controls-bottom-left"></div><div class="player-controls-bottom player-controls-bottom-right"></div></div></div></ytm-watch-player-controls>';
    scope.appendChild(root);
    const controls = root.querySelectorAll<HTMLElement>('.player-controls-bottom');
    Object.defineProperty(controls[0], 'getBoundingClientRect', {value: () => rect(12, 200, 312, 44)});
    Object.defineProperty(controls[1], 'getBoundingClientRect', {value: () => rect(324, 200, 66, 44)});
    const panel = document.createElement('div'); panel.id = VIDEO_SUBTITLE_PANEL_ID;
    const overlay = document.createElement('div'); overlay.id = VIDEO_TRANSLATION_OVERLAY_ID; overlay.textContent = '双语字幕';
    panel.appendChild(overlay); layer.appendChild(panel);
    const container = document.createElement('div'); player.appendChild(container);
    const bottom = () => {syncTranslationOverlayPosition(container); return panel.style.getPropertyValue('--fluent-read-video-subtitle-bottom');};
    expect(player.contains(controls[0])).toBe(false);
    expect(getYoutubeSubtitleControlsScope(player, null)).toBe(player);
    expect(getYoutubeSubtitleControlsScope(player, video)).toBe(scope);
    expect(bottom()).toBe('82px');
    for (const property of ['visibility', 'display', 'opacity'] as const) {
      root.style[property] = property === 'visibility' ? 'hidden' : property === 'display' ? 'none' : '0';
      expect(bottom()).toBe('12px');
      root.style.removeProperty(property);
      expect(bottom()).toBe('82px');
    }
    root.hidden = true; expect(bottom()).toBe('12px'); root.hidden = false;
    const outside = document.createElement('video'); document.body.appendChild(outside);
    expect(getYoutubeSubtitleControlsScope(player, outside)).toBe(player);
    expect(bottom()).toBe('82px');
    scope.appendChild(outside); expect(bottom()).toBe('12px');
    outside.remove(); expect(bottom()).toBe('82px');
    scope.classList.remove('player-container'); expect(bottom()).toBe('12px');
    scope.classList.add('player-container'); scope.id = 'unrelated-wrapper'; expect(bottom()).toBe('12px');
    // 即使整页误带相同 id/class，也不扩大查询范围到 body。
    document.body.id = 'player-container-id'; document.body.className = 'player-container'; expect(bottom()).toBe('12px');
  });

  it('does not reserve mobile sibling controls outside the painted video or in the upper area', () => {
    const {document, window, player, layer} = fixture({player: rect(0, 0, 402, 226), intrinsic: [400, 300]});
    Object.defineProperty(window, 'location', {configurable: true, value: new URL('https://m.youtube.com/watch?v=mobile')});
    player.id = 'movie_player'; player.classList.add('html5-video-player', 'ytp-mweb-player');
    const scope = document.createElement('div'); scope.id = 'player-container-id'; scope.className = 'player-container';
    player.before(scope); scope.appendChild(player);
    const controls = document.createElement('div'); controls.className = 'player-controls-bottom'; scope.appendChild(controls);
    let controlRect = rect(0, 190, 40, 30);
    Object.defineProperty(controls, 'getBoundingClientRect', {value: () => controlRect});
    expect(getVideoSubtitleViewport(player, layer)?.controlsInset).toBe(12);
    controlRect = rect(70, 20, 200, 30);
    expect(getVideoSubtitleViewport(player, layer)?.controlsInset).toBe(12);
    controlRect = rect(70, 190, 200, 30);
    expect(getVideoSubtitleViewport(player, layer)?.controlsInset).toBe(44);
  });

  it('constrains fullscreen captions by both notch sides and the upper/lower system safe areas', () => {
    const {document, player, layer} = fixture({player: rect(0, 0, 390, 219.375), intrinsic: [1920, 1080]});
    Object.defineProperty(document, 'fullscreenElement', {value: player});
    const panel = document.createElement('div'); panel.id = VIDEO_SUBTITLE_PANEL_ID;
    const overlay = document.createElement('div'); overlay.id = VIDEO_TRANSLATION_OVERLAY_ID; overlay.textContent = '双语字幕';
    panel.appendChild(overlay); layer.appendChild(panel);
    const container = document.createElement('div'); document.body.appendChild(container);
    syncTranslationOverlayPosition(container);
    expect(panel.style.maxWidth).toContain('env(safe-area-inset-left');
    expect(panel.style.maxWidth).toContain('env(safe-area-inset-right');
    expect(panel.style.left).toContain('env(safe-area-inset-right');
    expect(panel.style.getPropertyValue('--fluent-read-video-subtitle-bottom')).toContain('env(safe-area-inset-bottom');
    expect(panel.style.maxHeight).toContain('env(safe-area-inset-top');
    config.videoSubtitleAppearance = {...DEFAULT_VIDEO_SUBTITLE_APPEARANCE, position: 'top'};
    syncTranslationOverlayPosition(container);
    expect(panel.style.top).toContain('env(safe-area-inset-top');
  });

  it('500% 长双语字幕按可见画面适配，换短句后恢复请求字号', () => {
    const {document, layer} = fixture({intrinsic: [1080, 1920], objectFit: 'contain'});
    config.videoSubtitleAppearance = {...DEFAULT_VIDEO_SUBTITLE_APPEARANCE, fontScale: 500};
    const panel = document.createElement('div'); panel.id = VIDEO_SUBTITLE_PANEL_ID;
    const overlay = document.createElement('div'); overlay.id = VIDEO_TRANSLATION_OVERLAY_ID; overlay.textContent = 'Long bilingual subtitle';
    panel.appendChild(overlay); layer.appendChild(panel);
    let lines = 20;
    Object.defineProperty(panel, 'scrollHeight', {get: () => Number.parseFloat(panel.style.getPropertyValue('--fluent-read-video-subtitle-font-size')) * lines + 16});
    const container = document.createElement('div'); document.body.appendChild(container);
    syncTranslationOverlayPosition(container);
    const requested = 12 * 5;
    expect(Number.parseFloat(panel.style.getPropertyValue('--fluent-read-video-subtitle-font-size'))).toBeLessThan(requested);
    expect(panel.scrollHeight).toBeLessThanOrEqual(Number.parseFloat(panel.style.getPropertyValue('max-height')));
    lines = 2; overlay.textContent = 'Short'; syncTranslationOverlayPosition(container);
    expect(panel.style.getPropertyValue('--fluent-read-video-subtitle-font-size')).toBe(`${requested}px`);
    expect(config.videoSubtitleAppearance.fontScale).toBe(500);
    // 全屏 X 视频恢复常规 16px 基线字号。
    Object.defineProperty(document, 'fullscreenElement', {configurable: true, value: layer.parentElement});
    config.videoSubtitleAppearance = {...DEFAULT_VIDEO_SUBTITLE_APPEARANCE};
    syncTranslationOverlayPosition(container);
    expect(panel.style.getPropertyValue('--fluent-read-video-subtitle-font-size')).toBe('16px');
  });

  it('相同快照下重复定位跳过重排与样式写入，滚动窗口原生片段只测一次且兼容 Safari webkitFullscreenElement', () => {
    const {document, window, player, layer} = fixture({intrinsic: [1000, 600]});
    Object.defineProperty(window, 'location', {configurable: true, value: new URL('https://www.youtube.com/watch?v=memo')});
    const overlay = getOrCreateTranslationOverlay(player);
    const original = getOrCreateNormalizedCaptionOverlay(player);
    expect(overlay.getAttribute('dir')).toBe('auto');
    expect(original.getAttribute('dir')).toBe('auto');
    expect(overlay.hasAttribute('aria-live')).toBe(false);
    expect(original.hasAttribute('aria-live')).toBe(false);
    overlay.textContent = '稳定译文';
    original.textContent = 'Stable caption';
    layer.classList.add(VIDEO_NORMALIZED_CAPTION_ACTIVE_CLASS);
    const panel = overlay.parentElement!;
    const panelRect = vi.fn(() => rect(400, 400, 200, 45));
    const scrollHeight = vi.fn(() => 45);
    Object.defineProperties(panel, {
      getBoundingClientRect: {configurable: true, value: panelRect},
      scrollHeight: {configurable: true, get: scrollHeight},
    });
    const caption = document.createElement('div'); player.appendChild(caption);
    syncTranslationOverlayPosition(caption);
    expect(panelRect).toHaveBeenCalledOnce();
    const setProperty = vi.spyOn(panel.style, 'setProperty');
    panelRect.mockClear(); scrollHeight.mockClear();
    syncTranslationOverlayPosition(caption);
    expect(panelRect).not.toHaveBeenCalled();
    expect(scrollHeight).not.toHaveBeenCalled();
    expect(setProperty).not.toHaveBeenCalled();
    setProperty.mockRestore();

    // Safari webkitFullscreenElement 触发全屏约束，且 max-height 不重复减去双倍安全区。
    Object.defineProperty(document, 'webkitFullscreenElement', {configurable: true, value: player});
    syncTranslationOverlayPosition(caption);
    expect(panel.style.maxHeight).toContain('calc(100% - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 24px)');
    expect(panel.style.maxHeight).not.toContain('max(env(safe-area-inset-top');

    // 桌面双语原生滚动窗口避让只对每个原生片段调用一次 getBoundingClientRect。
    Object.defineProperty(document, 'webkitFullscreenElement', {configurable: true, value: null});
    layer.classList.remove(VIDEO_NORMALIZED_CAPTION_ACTIVE_CLASS);
    caption.innerHTML = '<div class="ytp-caption-window-rollup"><span class="ytp-caption-segment">Rollup line</span></div>';
    const rollup = caption.querySelector<HTMLElement>('.ytp-caption-window-rollup')!;
    const seg = caption.querySelector<HTMLElement>('.ytp-caption-segment')!;
    const segRect = vi.fn(() => rect(400, 520, 200, 30));
    Object.defineProperty(rollup, 'getBoundingClientRect', {value: () => rect(380, 500, 240, 60)});
    Object.defineProperty(seg, 'getBoundingClientRect', {value: segRect});
    syncTranslationOverlayPosition(caption);
    expect(segRect).toHaveBeenCalledOnce();
  });

  it('受守卫的 DOM 写入辅助识别浏览器优先级、无变化跳过，且样式包含 containment、GPU 进度条与高对比回退', () => {
    const {document} = fixture();
    const element = document.createElement('div');
    let storedValue = '';
    let storedPriority = '';
    Object.defineProperty(element, 'style', {
      value: {
        getPropertyValue: () => storedValue,
        getPropertyPriority: () => storedPriority,
        setProperty: vi.fn((_prop: string, value: string, priority = '') => {storedValue = value; storedPriority = priority;}),
        removeProperty: vi.fn(() => {storedValue = ''; storedPriority = ''; return '';}),
      },
    });
    expect(setStyleIfChanged(element, 'left', '10px')).toBe(true);
    expect(setStyleIfChanged(element, 'left', '10px')).toBe(false);
    expect(setStyleIfChanged(element, 'left', '10px', 'important')).toBe(true);
    expect(setStyleIfChanged(element, 'left', '10px', 'important')).toBe(false);
    expect(removeStyleIfPresent(element, 'left')).toBe(true);
    expect(removeStyleIfPresent(element, 'left')).toBe(false);
    const plain = document.createElement('div');
    expect(setAttrIfChanged(plain, 'data-x', '1')).toBe(true);
    expect(setAttrIfChanged(plain, 'data-x', '1')).toBe(false);
    expect(setDataIfChanged(plain, 'state', 'ready')).toBe(true);
    expect(setDataIfChanged(plain, 'state', 'ready')).toBe(false);
    // 滚动宿主在原 layer 没有 clip-path 时安全移除残留 clip-path。
    const layer = document.createElement('div'); layer.className = 'layer-cls';
    const host = document.createElement('div'); host.id = VIDEO_SUBTITLE_SCROLL_HOST_ID;
    host.style.setProperty('clip-path', 'inset(10px)', 'important');
    document.body.append(layer, host);
    syncSubtitleScrollHostState(layer);
    expect(host.className).toBe('layer-cls');
    expect(host.style.getPropertyValue('clip-path')).toBeUndefined();
    syncSubtitleScrollHostState(layer);

    const css = createVideoSubtitleStyle(document).textContent || '';
    expect(css).not.toContain('contain: layout style paint');
    expect(css).toContain('contain: layout style !important;');
    expect(css).toContain('transform: scaleX(var(--fluent-read-video-ai-progress-scale, 0)) !important;');
    expect(css).toContain('text-wrap: balance !important;');
    expect(css).toContain('-webkit-font-smoothing: antialiased !important;');
    expect(css).toContain('.fluent-read-video-menu-format-select');
    expect(css).toContain('@media (forced-colors: active)');
    expect(css).toContain(VIDEO_PLAYER_STATUS_ATTRIBUTE);
  });

  it('字幕布局观察器过滤高频进度条属性变更，并在纯属性变更时复用已缓存控件列表', () => {
    const f = mobileControlFixture();
    vi.stubGlobal('Element', f.window.Element);
    const callbacks: MutationCallback[] = [];
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('ResizeObserver', undefined);
    vi.stubGlobal('MutationObserver', class {
      constructor(callback: MutationCallback) {callbacks.push(callback);}
      observe() {}
      disconnect() {}
    });
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {frames.push(cb); return frames.length;});
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    const scrubber = f.document.createElement('div');
    scrubber.className = 'ytp-play-progress';
    f.player.appendChild(scrubber);
    const timeCurrent = f.document.createElement('span');
    timeCurrent.className = 'ytp-time-current';
    f.player.appendChild(timeCurrent);
    const layout = vi.fn();
    const observer = createSubtitleLayoutObserver(layout, () => true);
    observer.observe(f.player, f.video);
    frames.shift()?.(0);
    expect(layout).toHaveBeenCalledOnce();
    const querySpy = vi.spyOn(f.scope, 'querySelectorAll');
    // 60Hz 进度条与当前时间节点属性变更完全过滤，既不查询控件也不调度重排。
    callbacks[0]([
      {type: 'attributes', target: scrubber, addedNodes: [], removedNodes: []} as unknown as MutationRecord,
      {type: 'attributes', target: timeCurrent, addedNodes: [], removedNodes: []} as unknown as MutationRecord,
    ], {} as MutationObserver);
    expect(querySpy).not.toHaveBeenCalled();
    expect(frames).toHaveLength(0);
    // 同视频控件祖先的属性变更直接复用缓存控件列表，不触发控件选择器重查。
    callbacks[0]([
      {type: 'attributes', target: f.controls, addedNodes: [], removedNodes: []} as unknown as MutationRecord,
    ], {} as MutationObserver);
    expect(querySpy).not.toHaveBeenCalledWith(YOUTUBE_SUBTITLE_CONTROLS_SELECTOR);
    expect(frames).toHaveLength(1);
    frames.shift()?.(16);
    expect(layout).toHaveBeenCalledTimes(2);
    // childList 结构变更时重新查询并更新缓存。
    const extra = f.document.createElement('div'); extra.className = 'player-controls-bottom';
    f.controls.appendChild(extra);
    callbacks[0]([
      {type: 'childList', target: f.controls, addedNodes: [extra], removedNodes: []} as unknown as MutationRecord,
    ], {} as MutationObserver);
    expect(querySpy).toHaveBeenCalledWith(YOUTUBE_SUBTITLE_CONTROLS_SELECTOR);
    expect(frames).toHaveLength(1);
    frames.shift()?.(32);

    // 控件通过 class/id 属性动态加入或移出选择器时必须刷新缓存并重排；无关元素 class/id 变更不重查。
    querySpy.mockClear();
    const dynamicNode = f.document.createElement('div');
    f.controls.appendChild(dynamicNode);
    const unrelated = f.document.createElement('div');
    f.scope.appendChild(unrelated);
    const textNode = f.document.createTextNode('plain');
    f.scope.appendChild(textNode);
    callbacks[0]([
      {type: 'attributes', attributeName: 'class', target: unrelated, addedNodes: [], removedNodes: []} as unknown as MutationRecord,
      {type: 'attributes', attributeName: 'id', target: textNode, addedNodes: [], removedNodes: []} as unknown as MutationRecord,
    ], {} as MutationObserver);
    expect(querySpy).not.toHaveBeenCalledWith(YOUTUBE_SUBTITLE_CONTROLS_SELECTOR);
    expect(frames).toHaveLength(0);

    dynamicNode.className = 'player-controls-bottom';
    callbacks[0]([
      {type: 'attributes', attributeName: 'class', target: dynamicNode, addedNodes: [], removedNodes: []} as unknown as MutationRecord,
    ], {} as MutationObserver);
    expect(querySpy).toHaveBeenCalledWith(YOUTUBE_SUBTITLE_CONTROLS_SELECTOR);
    expect(frames).toHaveLength(1);
    frames.shift()?.(48);

    querySpy.mockClear();
    dynamicNode.className = 'plain-box';
    callbacks[0]([
      {type: 'attributes', attributeName: 'id', target: dynamicNode, addedNodes: [], removedNodes: []} as unknown as MutationRecord,
    ], {} as MutationObserver);
    expect(querySpy).toHaveBeenCalledWith(YOUTUBE_SUBTITLE_CONTROLS_SELECTOR);
    expect(frames).toHaveLength(1);
    frames.shift()?.(48);

    // 进度条/时间戳子树内部的 childList 与文本节点更新同样过滤，避免每秒时钟跳变重查控件。
    querySpy.mockClear();
    const timeText = f.document.createTextNode('0:02');
    timeCurrent.appendChild(timeText);
    const scrubberContainer = f.document.createElement('div');
    scrubberContainer.className = 'ytp-scrubber-container';
    const scrubberInner = f.document.createElement('div');
    scrubberContainer.appendChild(scrubberInner);
    f.player.appendChild(scrubberContainer);
    callbacks[0]([
      {type: 'childList', target: timeCurrent, addedNodes: [timeText], removedNodes: []} as unknown as MutationRecord,
      {type: 'childList', target: timeText, addedNodes: [], removedNodes: []} as unknown as MutationRecord,
      {type: 'attributes', attributeName: 'style', target: scrubberInner, addedNodes: [], removedNodes: []} as unknown as MutationRecord,
    ], {} as MutationObserver);
    expect(querySpy).not.toHaveBeenCalled();
    expect(frames).toHaveLength(0);
    observer.destroy();
    frames.length = 0;
    observer.observe(f.player, f.video);
    expect(frames).toHaveLength(0);
  });

  it('omits clip-path when all viewport insets are <= 0.5 and clears scroll host clip-path on transition back from letterboxed', () => {
    const f = fixture({
      player: rect(0, 0, 1280, 720),
      layer: rect(0, 0, 1280, 720),
      video: rect(0, 0, 1280, 720),
      intrinsic: [1920, 1080],
      objectFit: 'contain',
    });
    Object.defineProperty(f.window, 'location', {configurable: true, value: new URL('https://www.youtube.com/watch?v=X82PTmSGbpo')});
    const overlay = getOrCreateTranslationOverlay(f.player);
    overlay.textContent = '16:9 windowed caption';
    const container = f.document.createElement('div');
    f.player.appendChild(container);
    const host = f.document.createElement('div');
    host.id = VIDEO_SUBTITLE_SCROLL_HOST_ID;
    f.document.body.appendChild(host);

    // Standard 16:9 windowed mode (all 4 insets = 0): no clip-path mask surface
    syncTranslationOverlayPosition(container);
    expect(f.layer.style.getPropertyValue('clip-path') || '').toBe('');
    syncSubtitleScrollHostState(f.layer);
    expect(host.style.getPropertyValue('clip-path') || '').toBe('');

    // Sub-pixel rounding (<= 0.5px on all 4 edges): still omits clip-path
    Object.defineProperty(f.video, 'videoWidth', {configurable: true, value: 1279});
    Object.defineProperty(f.video, 'videoHeight', {configurable: true, value: 719});
    Object.defineProperty(f.video, 'getBoundingClientRect', {configurable: true, value: () => rect(0.5, 0.5, 1279, 719)});
    Object.defineProperty(f.video, 'offsetWidth', {configurable: true, value: 1279});
    Object.defineProperty(f.video, 'offsetHeight', {configurable: true, value: 719});
    Object.defineProperty(f.window, 'location', {configurable: true, value: new URL('https://www.youtube.com/watch?v=X82PTmSGbpo&t=1')});
    syncTranslationOverlayPosition(container);
    expect(f.layer.style.getPropertyValue('clip-path') || '').toBe('');

    // Letterboxed video (top/bottom inset > 0.5px): applies clip-path and mirrors to scroll host
    Object.defineProperty(f.video, 'videoWidth', {configurable: true, value: 1920});
    Object.defineProperty(f.video, 'videoHeight', {configurable: true, value: 800});
    Object.defineProperty(f.video, 'getBoundingClientRect', {configurable: true, value: () => rect(0, 0, 1280, 720)});
    Object.defineProperty(f.video, 'offsetWidth', {configurable: true, value: 1280});
    Object.defineProperty(f.video, 'offsetHeight', {configurable: true, value: 720});
    syncTranslationOverlayPosition(container);
    expect(f.layer.style.getPropertyValue('clip-path')).toContain('inset(');
    syncSubtitleScrollHostState(f.layer);
    expect(host.style.getPropertyValue('clip-path')).toBe(f.layer.style.getPropertyValue('clip-path'));

    // Transition back to standard 16:9: removes clip-path cleanly from both layer and scroll host
    Object.defineProperty(f.video, 'videoWidth', {configurable: true, value: 1920});
    Object.defineProperty(f.video, 'videoHeight', {configurable: true, value: 1080});
    syncTranslationOverlayPosition(container);
    expect(f.layer.style.getPropertyValue('clip-path') || '').toBe('');
    syncSubtitleScrollHostState(f.layer);
    expect(host.style.getPropertyValue('clip-path') || '').toBe('');
  });

  it('字号适配缓存区分显示模式与逐字高亮开关，且 0 高度测量不污染缓存', () => {
    const {document, window, player, layer} = fixture({intrinsic: [1080, 1920], objectFit: 'contain'});
    Object.defineProperty(window, 'location', {configurable: true, value: new URL('https://www.youtube.com/watch?v=fontfit')});
    config.videoSubtitleAppearance = {...DEFAULT_VIDEO_SUBTITLE_APPEARANCE, fontScale: 500, karaoke: false};
    const overlay = getOrCreateTranslationOverlay(player);
    const original = getOrCreateNormalizedCaptionOverlay(player);
    overlay.textContent = '较长译文字幕';
    original.textContent = 'Long original caption';
    layer.classList.add(VIDEO_NORMALIZED_CAPTION_ACTIVE_CLASS);
    const panel = overlay.parentElement!;
    let factor = 20;
    const scrollHeight = vi.fn(() => Number.parseFloat(panel.style.getPropertyValue('--fluent-read-video-subtitle-font-size')) * factor + 16);
    Object.defineProperty(panel, 'scrollHeight', {configurable: true, get: scrollHeight});
    const caption = document.createElement('div');
    player.appendChild(caption);

    syncTranslationOverlayPosition(caption);
    const bilingualSize = Number.parseFloat(panel.style.getPropertyValue('--fluent-read-video-subtitle-font-size'));
    expect(bilingualSize).toBeLessThan(80);

    // 切换为仅译文模式后行数变少，fontFitKey 必须失效并重新适配字号。
    factor = 2;
    config.videoSubtitleDisplayMode = 'translation-only';
    syncTranslationOverlayPosition(caption);
    const translationOnlySize = Number.parseFloat(panel.style.getPropertyValue('--fluent-read-video-subtitle-font-size'));
    expect(translationOnlySize).toBeGreaterThan(bilingualSize);

    // 切换 karaoke 开关同样必须重新测量。
    factor = 18;
    config.videoSubtitleAppearance = {...config.videoSubtitleAppearance, karaoke: true};
    syncTranslationOverlayPosition(caption);
    const karaokeSize = Number.parseFloat(panel.style.getPropertyValue('--fluent-read-video-subtitle-font-size'));
    expect(karaokeSize).toBeLessThan(translationOnlySize);

    // 0 高度（如 display: none）不应写入缓存，恢复可见测量后可重新计算并缓存。
    const cacheTarget = {};
    let applied = 0;
    const apply = (size: number) => {applied = size;};
    const zeroMeasure = vi.fn(() => 0);
    expect(fitVideoSubtitleFontSize(100, 120, apply, zeroMeasure, 8, {target: cacheTarget, key: 'hidden-key'})).toBe(100);
    const visibleMeasure = vi.fn(() => applied * 4 + 16);
    const fitted = fitVideoSubtitleFontSize(100, 120, apply, visibleMeasure, 8, {target: cacheTarget, key: 'hidden-key'});
    expect(fitted).toBeLessThan(30);
    expect(visibleMeasure).toHaveBeenCalled();
  });

  it('通过 ResizeObserver 缓存播放器几何并在未变尺寸下零重复测量，切换元素/卸载/HTML媒体时断开观察器', async () => {
    const callbacks: ResizeObserverCallback[] = [];
    const observed: Element[] = [];
    const disconnected: number[] = [];
    let roCount = 0;
    class FakeResizeObserver {
      readonly id = ++roCount;
      constructor(cb: ResizeObserverCallback) { callbacks.push(cb); }
      observe(target: Element) { observed.push(target); }
      unobserve() {}
      disconnect() { disconnected.push(this.id); }
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);

    const {document, window, player, video, layer} = fixture({intrinsic: [1000, 600]});
    Object.defineProperty(window, 'location', {configurable: true, value: new URL('https://www.youtube.com/watch?v=ro')});
    const playerRect = vi.fn(() => rect(0, 0, 1000, 600));
    const layerRect = vi.fn(() => rect(0, 0, 1000, 600));
    const videoRect = vi.fn(() => rect(0, 0, 1000, 600));
    Object.defineProperty(player, 'getBoundingClientRect', {configurable: true, value: playerRect});
    Object.defineProperty(layer, 'getBoundingClientRect', {configurable: true, value: layerRect});
    Object.defineProperty(video, 'getBoundingClientRect', {configurable: true, value: videoRect});
    const overlay = getOrCreateTranslationOverlay(player);
    const panel = overlay.parentElement!;
    overlay.textContent = 'First cue';
    layer.classList.add(VIDEO_NORMALIZED_CAPTION_ACTIVE_CLASS);
    const caption = document.createElement('div');
    player.appendChild(caption);
    const queryControls = vi.spyOn(player, 'querySelectorAll');

    // 首次同步：测量一次并建立 ResizeObserver；桌面非 autoBottom 不查询 controls。
    syncTranslationOverlayPosition(caption);
    expect(playerRect).toHaveBeenCalledTimes(1);
    expect(layerRect).toHaveBeenCalledTimes(1);
    expect(videoRect).toHaveBeenCalledTimes(1);
    expect(queryControls).not.toHaveBeenCalledWith(YOUTUBE_SUBTITLE_CONTROLS_SELECTOR);
    expect(observed).toEqual([player, layer, video]);

    // 未变尺寸且未变文本：完全零 getBoundingClientRect 调用。
    playerRect.mockClear();
    layerRect.mockClear();
    videoRect.mockClear();
    syncTranslationOverlayPosition(caption);
    expect(playerRect).not.toHaveBeenCalled();
    expect(layerRect).not.toHaveBeenCalled();
    expect(videoRect).not.toHaveBeenCalled();

    // 未变尺寸仅换文本：仍零 player/layer/video 布局读取；panel.style.left 不约束可用宽度时不重复重置 left。
    panel.style.setProperty('left', '12px');
    overlay.textContent = 'Second cue text';
    syncTranslationOverlayPosition(caption);
    expect(playerRect).not.toHaveBeenCalled();
    expect(layerRect).not.toHaveBeenCalled();
    expect(videoRect).not.toHaveBeenCalled();

    // ResizeObserver 回调触发后脏化缓存并在下次同步重新测量。
    callbacks[0]([], {} as ResizeObserver);
    syncTranslationOverlayPosition(caption);
    expect(playerRect).toHaveBeenCalledTimes(1);
    expect(layerRect).toHaveBeenCalledTimes(1);
    expect(videoRect).toHaveBeenCalledTimes(1);

    // 零尺寸视频被缓存后避免重复读取，恢复前不抖动。
    playerRect.mockClear(); layerRect.mockClear(); videoRect.mockClear();
    videoRect.mockReturnValue(rect(0, 0, 0, 0));
    callbacks[0]([], {} as ResizeObserver);
    syncTranslationOverlayPosition(caption);
    playerRect.mockClear(); layerRect.mockClear(); videoRect.mockClear();
    syncTranslationOverlayPosition(caption);
    expect(playerRect).not.toHaveBeenCalled();
    videoRect.mockReturnValue(rect(0, 0, 1000, 600));
    callbacks[0]([], {} as ResizeObserver);
    syncTranslationOverlayPosition(caption);

    // autoBottom（如 X 页面）在缓存命中时读取 live playerRect 校准滚动偏移。
    Object.defineProperty(window, 'location', {configurable: true, value: new URL('https://x.com/status/99')});
    syncTranslationOverlayPosition(caption);
    playerRect.mockClear(); layerRect.mockClear(); videoRect.mockClear();
    overlay.textContent = 'Scrolled X cue';
    syncTranslationOverlayPosition(caption);
    expect(layerRect).not.toHaveBeenCalled();
    expect(videoRect).not.toHaveBeenCalled();

    // 无 video 节点时正常观察 player/layer；切换 player 时断开旧观察器。
    video.remove();
    syncTranslationOverlayPosition(caption);
    expect(disconnected).toContain(1);
    const secondPlayer = document.createElement('div');
    Object.defineProperty(secondPlayer, 'getBoundingClientRect', {configurable: true, value: () => rect(0, 0, 800, 450)});
    document.body.appendChild(secondPlayer);
    secondPlayer.appendChild(layer);
    syncTranslationOverlayPosition(caption);
    expect(disconnected).toContain(2);

    // HTML media 宿主触发断开旧 ResizeObserver。
    const htmlMediaMod = await import('@/src/features/video-subtitle/content/htmlMedia');
    const audio = document.createElement('audio');
    secondPlayer.appendChild(audio);
    Object.defineProperty(secondPlayer, 'clientWidth', {configurable: true, value: 0});
    Object.defineProperty(secondPlayer, 'clientHeight', {configurable: true, value: 0});
    const mediaSpy = vi.spyOn(htmlMediaMod, 'htmlMediaForPlayer').mockImplementation(target => (target === secondPlayer ? audio : undefined));
    syncTranslationOverlayPosition(caption);
    expect(disconnected).toContain(3);

    // removeTranslationOverlay 清理观察器，再次触发无 ResizeObserver 路径同样安全。
    mediaSpy.mockRestore();
    audio.remove();
    const newVideo = document.createElement('video');
    Object.defineProperty(newVideo, 'getBoundingClientRect', {configurable: true, value: () => rect(0, 0, 800, 450)});
    secondPlayer.appendChild(newVideo);
    syncTranslationOverlayPosition(caption);
    removeTranslationOverlay();
    expect(disconnected.length).toBeGreaterThanOrEqual(4);
  });

  it('覆盖 ui.ts 辅助分支（URL/下载/X 容器/关键词偏移/可读性/粗指针/重复样式安装）以保证全文件四维 100% 覆盖', async () => {
    vi.resetModules();
    const uiMod = await import('@/src/features/video-subtitle/content/ui');
    const parsed = parseHTML('<!doctype html><html><head></head><body></body></html>');
    const {document, window} = parsed;
    Object.defineProperty(window, 'location', {configurable: true, value: new URL('https://www.youtube.com/watch?v=edge')});
    Object.defineProperty(window, 'matchMedia', {configurable: true, value: vi.fn(() => ({matches: true}))});
    vi.stubGlobal('document', document);
    vi.stubGlobal('window', window);
    vi.stubGlobal('HTMLElement', window.HTMLElement);
    vi.stubGlobal('HTMLVideoElement', window.HTMLVideoElement);
    vi.stubGlobal('HTMLStyleElement', window.HTMLStyleElement);
    vi.stubGlobal('getComputedStyle', (el: Element) => ({
      display: (el as HTMLElement).style.display || 'block',
      visibility: (el as HTMLElement).style.visibility || 'visible',
      opacity: (el as HTMLElement).style.opacity || '1',
      objectFit: (el as HTMLElement).dataset.fit || 'none',
      objectPosition: (el as HTMLElement).dataset.pos ?? '',
    }));

    // 1. readI18nParams 非法 JSON、refreshVideoUiAccessibility 无 readingLabelKey
    const root = document.createElement('div');
    const bad = document.createElement('span');
    bad.dataset.i18nKey = 'video.displayMode';
    bad.dataset.i18nParams = '{bad';
    root.appendChild(bad);
    uiMod.refreshVideoUiText(root, 'zh-CN');
    const readingNode = document.createElement('div');
    readingNode.id = uiMod.VIDEO_READING_OVERLAY_ID;
    document.body.appendChild(readingNode);
    uiMod.refreshVideoUiAccessibility(null, null, document, 'zh-CN', 'ok');

    // 2. renderVideoReadingAnnotation 跨父节点归位 & renderHumanVideoCaption 无 layer / 有 layer
    const player = document.createElement('div');
    document.body.appendChild(player);
    uiMod.renderVideoReadingAnnotation(player, 'hi', '');
    expect(readingNode.parentElement?.id).toBe(uiMod.VIDEO_SUBTITLE_PANEL_ID);
    const layer = document.getElementById(uiMod.VIDEO_TRANSLATION_LAYER_ID)!;
    layer.id = 'temp-layer';
    const caption = document.createElement('div');
    uiMod.renderHumanVideoCaption(player, caption, 'src', 'dst');
    layer.id = uiMod.VIDEO_TRANSLATION_LAYER_ID;
    uiMod.renderHumanVideoCaption(player, caption, 'src2', 'dst2');

    // 3. createVideoSubtitleKaraoke 在 getCue() 返回 null 与有效 cue 时的回调
    const karaoke = uiMod.createVideoSubtitleKaraoke(() => null, () => null, () => 0);
    karaoke.sync();
    karaoke.destroy();
    const karaokeCue = uiMod.createVideoSubtitleKaraoke(
      () => document.createElement('video'),
      () => ({startMs: 0, durationMs: 1000, text: 'a'}),
      () => 100,
    );
    karaokeCue.sync();
    karaokeCue.destroy();

    // 4. getOrCreate* 跨父节点迁移与 removeTranslationOverlay 孤儿清理
    const strayOverlay = document.getElementById(uiMod.VIDEO_TRANSLATION_OVERLAY_ID)!;
    const strayNorm = document.getElementById(uiMod.VIDEO_NORMALIZED_CAPTION_OVERLAY_ID)!;
    document.body.append(strayOverlay, strayNorm);
    uiMod.getOrCreateTranslationOverlay(player);
    uiMod.getOrCreateNormalizedCaptionOverlay(player);
    document.body.append(strayOverlay, strayNorm);
    layer.remove();
    uiMod.removeTranslationOverlay();
    expect(document.getElementById(uiMod.VIDEO_TRANSLATION_OVERLAY_ID)).toBeNull();
    expect(document.getElementById(uiMod.VIDEO_NORMALIZED_CAPTION_OVERLAY_ID)).toBeNull();

    // 5. getVideoSubtitleViewport positionOffset 关键词、未知值、空/纯空白 objectPosition 及 offsetWidth/Height=0
    const vpPlayer = document.createElement('div');
    const vpLayer = document.createElement('div');
    const vpVideo = document.createElement('video');
    vpPlayer.append(vpVideo, vpLayer);
    document.body.appendChild(vpPlayer);
    Object.defineProperty(vpPlayer, 'getBoundingClientRect', {configurable: true, value: () => rect(0, 0, 400, 300)});
    Object.defineProperty(vpLayer, 'getBoundingClientRect', {configurable: true, value: () => rect(0, 0, 400, 300)});
    Object.defineProperty(vpLayer, 'clientWidth', {configurable: true, value: 400});
    Object.defineProperty(vpLayer, 'clientHeight', {configurable: true, value: 300});
    Object.defineProperty(vpVideo, 'getBoundingClientRect', {configurable: true, value: () => rect(0, 0, 400, 300)});
    Object.defineProperty(vpVideo, 'videoWidth', {configurable: true, value: 100});
    Object.defineProperty(vpVideo, 'videoHeight', {configurable: true, value: 100});
    Object.defineProperty(vpVideo, 'offsetWidth', {configurable: true, value: 0});
    Object.defineProperty(vpVideo, 'offsetHeight', {configurable: true, value: 0});
    for (const pos of ['', '   ', 'left top', 'right bottom', 'center nope', 'calc(25% - 3px) 10px']) {
      vpVideo.dataset.pos = pos;
      expect(uiMod.getVideoSubtitleViewport(vpPlayer, vpLayer)).not.toBeNull();
    }

    // 6. htmlMedia 非零 clientWidth/Height 且无 measuredPlayerRect
    const htmlMediaMod = await import('@/src/features/video-subtitle/content/htmlMedia');
    const audioEl = document.createElement('audio');
    Object.defineProperty(vpPlayer, 'clientWidth', {configurable: true, value: 320});
    Object.defineProperty(vpPlayer, 'clientHeight', {configurable: true, value: 120});
    const mediaSpy = vi.spyOn(htmlMediaMod, 'htmlMediaForPlayer').mockReturnValue(audioEl);
    expect(uiMod.getVideoSubtitleViewport(vpPlayer, vpLayer)?.controlsInset).toBe(8);
    mediaSpy.mockRestore();

    // 7. getXSubtitleBottomInset（含 controls/hover 与 activeElement）、findCaptionContainer、findVideoPlayer、findXNativeControls
    vpPlayer.innerHTML = '';
    const v2 = document.createElement('video');
    Object.defineProperty(v2, 'controls', {configurable: true, value: true});
    Object.defineProperty(v2, 'paused', {configurable: true, value: false});
    vpPlayer.appendChild(v2);
    vi.spyOn(vpPlayer, 'matches').mockReturnValue(true);
    expect(uiMod.getXSubtitleBottomInset(vpPlayer)).toBe(56);
    vi.spyOn(vpPlayer, 'matches').mockReturnValue(false);
    const focusChild = document.createElement('button');
    vpPlayer.appendChild(focusChild);
    Object.defineProperty(document, 'activeElement', {configurable: true, value: focusChild});
    expect(uiMod.getXSubtitleBottomInset(vpPlayer)).toBe(56);
    Object.defineProperty(document, 'activeElement', {configurable: true, value: document.body});
    const ctrlWrap = document.createElement('div');
    const settingsWrap = document.createElement('div');
    const settingsBtn = document.createElement('button');
    const playBtn = document.createElement('button');
    settingsWrap.appendChild(settingsBtn);
    ctrlWrap.append(settingsWrap, playBtn);
    vpPlayer.appendChild(ctrlWrap);
    expect(uiMod.findXNativeControls(vpPlayer, settingsBtn)).toBe(ctrlWrap);
    expect(uiMod.findXNativeControls(vpPlayer, focusChild)).toBe(vpPlayer);

    document.body.innerHTML = '';
    const rawCaption = document.createElement('div');
    rawCaption.className = 'ytp-caption-window-container';
    document.body.appendChild(rawCaption);
    expect(uiMod.findCaptionContainer()).toBe(rawCaption);
    const seg = document.createElement('span');
    seg.className = 'ytp-caption-segment';
    seg.textContent = 'Visible line';
    rawCaption.appendChild(seg);
    expect(uiMod.findCaptionContainer()).toBe(rawCaption);
    rawCaption.remove();
    const fallbackWrap = document.createElement('div');
    const fallbackVideo = document.createElement('video');
    Object.defineProperty(fallbackWrap, 'getBoundingClientRect', {configurable: true, value: () => rect(0, 0, 320, 200)});
    fallbackWrap.appendChild(fallbackVideo);
    document.body.appendChild(fallbackWrap);
    expect(uiMod.findVideoPlayer()).toBe(fallbackWrap);

    Object.defineProperty(window, 'location', {configurable: true, value: new URL('https://x.com/user/status/777')});
    const article = document.createElement('article');
    const postLink = document.createElement('a');
    postLink.setAttribute('href', 'http://[');
    const validLink = document.createElement('a');
    validLink.setAttribute('href', '/status/777');
    const playerInArticle = document.createElement('div');
    playerInArticle.setAttribute('data-testid', 'videoPlayer');
    const vInArticle = document.createElement('video');
    const wrapperOutside = document.createElement('div');
    wrapperOutside.append(postLink, vInArticle);
    article.append(validLink, wrapperOutside, playerInArticle);
    document.body.appendChild(article);
    expect(uiMod.findVideoPlayer()).toBe(playerInArticle);
    article.remove();
    const singlePost = document.createElement('article');
    const singleWrap = document.createElement('div');
    const badHref = document.createElement('a');
    badHref.setAttribute('href', 'http://[');
    const emptyHref = document.createElement('a');
    emptyHref.setAttribute('href', '');
    singleWrap.append(badHref, emptyHref, document.createElement('video'));
    singlePost.appendChild(singleWrap);
    document.body.appendChild(singlePost);
    expect(uiMod.findVideoPlayer()).toBe(fallbackWrap);
    singlePost.remove();

    // 8. URL 异常、下载守卫与无 body 分支
    expect(uiMod.isOriginalTimedTextUrl('http://[')).toBe(false);
    expect(uiMod.getVideoPageKey('http://[')).toBe('http://[');
    expect(() => uiMod.downloadSubtitleSrt('   ', '')).toThrow();
    const origBody = document.body;
    const fakeAnchor = document.createElement('a');
    vi.spyOn(fakeAnchor, 'click').mockImplementation(() => undefined);
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) => (tag === 'a' ? fakeAnchor : origCreate(tag)));
    vi.stubGlobal('URL', Object.assign(URL, {createObjectURL: vi.fn(() => 'blob:mock'), revokeObjectURL: vi.fn()}));
    vi.useFakeTimers();
    Object.defineProperty(document, 'body', {configurable: true, value: null});
    uiMod.downloadSubtitleSrt('1\n00:00:00,000 --> 00:00:01,000\nHi', '');
    vi.advanceTimersByTime(1000);
    Object.defineProperty(document, 'body', {configurable: true, value: origBody});
    vi.useRealTimers();

    // 9. getAppearanceRawKey(null)、center + viewport===null、有读音超长滚动、nativeAvoidance 全屏/零高、coarse pointer=null、无 head 样式安装、下载错误文案
    config.videoSubtitleAppearance = null as never;
    config.videoSubtitleDisplayMode = 'bilingual';
    const syncPlayer = document.createElement('div');
    const syncLayer = document.createElement('div');
    syncLayer.id = uiMod.VIDEO_TRANSLATION_LAYER_ID;
    const syncPanel = document.createElement('div');
    syncPanel.id = uiMod.VIDEO_SUBTITLE_PANEL_ID;
    const syncOverlay = document.createElement('div');
    syncOverlay.id = uiMod.VIDEO_TRANSLATION_OVERLAY_ID;
    syncOverlay.textContent = 'Long reading text';
    const syncReading = document.createElement('div');
    syncReading.id = uiMod.VIDEO_READING_OVERLAY_ID;
    syncReading.textContent = 'r'.repeat(80);
    syncPanel.append(syncOverlay, syncReading);
    syncLayer.appendChild(syncPanel);
    syncPlayer.appendChild(syncLayer);
    document.body.appendChild(syncPlayer);
    Object.defineProperty(syncPlayer, 'getBoundingClientRect', {configurable: true, value: () => rect(0, 0, 500, 120)});
    Object.defineProperty(syncLayer, 'getBoundingClientRect', {configurable: true, value: () => rect(0, 0, 500, 120)});
    Object.defineProperty(syncPanel, 'scrollHeight', {configurable: true, get: () => 500});
    Object.defineProperty(syncPanel, 'getBoundingClientRect', {configurable: true, value: () => rect(0, 0, 200, 100)});
    const cap = document.createElement('div');
    syncPlayer.appendChild(cap);
    uiMod.syncTranslationOverlayPosition(cap);
    expect(syncPanel.dataset.fluentReadSubtitleScrollable).toBe('true');

    // center + viewport === null
    config.videoSubtitleAppearance = {...DEFAULT_VIDEO_SUBTITLE_APPEARANCE, position: 'center'};
    uiMod.syncTranslationOverlayPosition(cap);
    expect(syncPanel.style.top).toBe('50%');

    // matchMedia 返回 null 的新模块实例 + 桌面全屏原生避让（含 playerRect.height === 0 回退）
    vi.resetModules();
    Object.defineProperty(window, 'location', {configurable: true, value: new URL('https://www.youtube.com/watch?v=avoid')});
    Object.defineProperty(window, 'matchMedia', {configurable: true, value: vi.fn(() => null)});
    const uiMod2 = await import('@/src/features/video-subtitle/content/ui');
    config.videoSubtitleAppearance = {...DEFAULT_VIDEO_SUBTITLE_APPEARANCE, position: 'bottom'};
    const avoidPlayer = document.createElement('div');
    const avoidLayer = document.createElement('div');
    avoidLayer.id = uiMod2.VIDEO_TRANSLATION_LAYER_ID;
    const avoidPanel = document.createElement('div');
    avoidPanel.id = uiMod2.VIDEO_SUBTITLE_PANEL_ID;
    const avoidOverlay = document.createElement('div');
    avoidOverlay.id = uiMod2.VIDEO_TRANSLATION_OVERLAY_ID;
    avoidOverlay.textContent = 'Avoid line';
    avoidPanel.appendChild(avoidOverlay);
    avoidLayer.appendChild(avoidPanel);
    avoidPlayer.appendChild(avoidLayer);
    const avoidCap = document.createElement('div');
    const avoidSeg = document.createElement('span');
    avoidSeg.className = 'ytp-caption-segment';
    avoidSeg.textContent = 'Native';
    Object.defineProperty(avoidSeg, 'getBoundingClientRect', {configurable: true, value: () => rect(0, 40, 100, 20)});
    avoidCap.appendChild(avoidSeg);
    avoidPlayer.appendChild(avoidCap);
    document.body.innerHTML = '';
    document.body.appendChild(avoidPlayer);
    Object.defineProperty(avoidPlayer, 'getBoundingClientRect', {configurable: true, value: () => rect(0, 0, 1000, 0)});
    Object.defineProperty(avoidLayer, 'getBoundingClientRect', {configurable: true, value: () => rect(0, 0, 1000, 0)});
    Object.defineProperty(avoidPanel, 'getBoundingClientRect', {configurable: true, value: () => rect(400, 0, 200, 40)});
    Object.defineProperty(document, 'fullscreenElement', {configurable: true, value: avoidPlayer});
    uiMod2.syncTranslationOverlayPosition(avoidCap);
    expect(avoidPanel.style.getPropertyValue('--fluent-read-video-subtitle-bottom')).toContain('env(safe-area-inset-bottom');

    const origHead = document.head;
    Object.defineProperty(document, 'head', {configurable: true, value: null});
    uiMod2.installVideoSubtitleStyle();
    expect(uiMod2.installVideoSubtitleStyle().tagName).toBe('STYLE');
    Object.defineProperty(document, 'head', {configurable: true, value: origHead});
    expect(uiMod2.getVideoSubtitleDownloadErrorMessage(new Error('没有可用的 YouTube 字幕轨道'))).toBeTruthy();
    expect(uiMod2.getVideoSubtitleDownloadErrorMessage(new Error('先打开原生字幕'))).toBeTruthy();
    expect(uiMod2.getVideoSubtitleDownloadErrorMessage(new Error('字幕轨道请求失败'))).toBeTruthy();
    expect(uiMod2.getVideoSubtitleDownloadErrorMessage('other')).toBeTruthy();
    expect(uiMod2.getVideoSubtitleDownloadErrorMessage(null)).toBeTruthy();
    uiMod2.removeTranslationOverlay();
  });

});
