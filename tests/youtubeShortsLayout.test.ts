/**
 * @file tests/youtubeShortsLayout.test.ts
 * 文件职责：验证 YouTube Shorts（桌面 ViewModel 与移动 m.youtube.com/shorts）字幕避让、外层宿主提升、fallback 按钮与菜单定位/清理契约。
 * 主要内容：覆盖 youtubeControlsScope 识别与唯一视频隔离、findVideoPlayer 跳过 0×0 隐藏播放器、字幕在宽屏/高屏/窄屏 Shorts 下避开元数据与右侧操作栏并保持在 scrollHost、fallbackHost 与 menuHost 提升/偏移/恢复/销毁及 100% 新增分支覆盖。
 * 模块边界：仅使用 linkedom 离线夹具测试自有模块，不启动浏览器或翻译运行时。
 */
import {afterEach, describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';

vi.mock('@/src/services/config/store', () => ({
  config: {
    uiLanguage: 'zh-CN',
    videoSubtitleAppearance: undefined,
    videoSubtitleDisplayMode: 'bilingual',
    videoSubtitleVisible: true,
    on: true,
    videoTranslationEnabled: true,
  },
}));

import {config} from '@/src/services/config/store';
import {DEFAULT_VIDEO_SUBTITLE_APPEARANCE} from '@/src/core/config/videoSubtitleAppearance';
import {
  getYoutubeSubtitleControlsScope,
  isYoutubeShortsControlsScope,
  YOUTUBE_SUBTITLE_CONTROLS_SELECTOR,
} from '@/src/features/video-subtitle/content/youtubeControlsScope';
import {
  findVideoPlayer,
  getOrCreateNormalizedCaptionOverlay,
  getOrCreateTranslationOverlay,
  syncTranslationOverlayPosition,
  VIDEO_FALLBACK_CONTROLS_CLASS,
  VIDEO_FALLBACK_VISIBLE_ATTRIBUTE,
  VIDEO_NORMALIZED_CAPTION_ACTIVE_CLASS,
  VIDEO_TRANSLATION_LAYER_ID,
} from '@/src/features/video-subtitle/content/ui';
import {VIDEO_SUBTITLE_SCROLL_HOST_ID} from '@/src/features/video-subtitle/content/subtitleControlLayout';
import {createVideoPlayerBinding} from '@/src/features/video-subtitle/content/videoPlayerBinding';
import type {VideoPlayerLocator, VideoPlayerTarget} from '@/src/features/video-subtitle/content/videoPlayerLocator';

type Rect = {left: number; top: number; width: number; height: number; right: number; bottom: number; x: number; y: number; toJSON(): object};

function makeRect(left: number, top: number, width: number, height: number): Rect {
  return {left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({})};
}

function setBounds(element: HTMLElement, bounds: Rect, clientWidth = bounds.width, clientHeight = bounds.height): void {
  Object.defineProperties(element, {
    getBoundingClientRect: {configurable: true, value: () => bounds},
    clientWidth: {configurable: true, value: clientWidth},
    clientHeight: {configurable: true, value: clientHeight},
    offsetWidth: {configurable: true, value: clientWidth},
    offsetHeight: {configurable: true, value: clientHeight},
  });
}

function installGlobals(document: Document, window: Window & typeof globalThis, url = 'https://www.youtube.com/shorts/wS0BjlmARAY') {
  Object.defineProperty(window, 'location', {configurable: true, value: new URL(url)});
  vi.stubGlobal('document', document);
  vi.stubGlobal('window', window);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  vi.stubGlobal('HTMLVideoElement', window.HTMLVideoElement);
  vi.stubGlobal('HTMLStyleElement', window.HTMLStyleElement);
  vi.stubGlobal('Element', window.Element);
  vi.stubGlobal('Node', window.Node);
  vi.stubGlobal('Event', window.Event);
  vi.stubGlobal('MouseEvent', window.MouseEvent);
  vi.stubGlobal('MutationObserver', window.MutationObserver);
  vi.stubGlobal('getComputedStyle', (element: Element) => {
    const html = element as HTMLElement;
    return {
      display: html.style.display || 'block',
      visibility: html.style.visibility || 'visible',
      opacity: html.style.opacity || '1',
      position: html.style.position || 'relative',
      objectFit: element.tagName === 'VIDEO' ? 'contain' : '',
      objectPosition: '50% 50%',
    };
  });
}

function desktopShortsFixture(options: {
  playerRect?: Rect;
  metadataRect?: Rect;
  actionsRect?: Rect;
  scrubberRect?: Rect;
  topControlsRect?: Rect;
  url?: string;
} = {}) {
  config.videoSubtitleAppearance = {...DEFAULT_VIDEO_SUBTITLE_APPEARANCE};
  config.videoSubtitleDisplayMode = 'bilingual';
  config.videoSubtitleVisible = true;
  config.on = true;
  config.videoTranslationEnabled = true;

  const {document, window} = parseHTML(`<!doctype html><html><body>
    <ytd-reel-video-renderer id="reel-video-renderer">
      <div id="short-video-container">
        <div class="player-wrapper">
          <div id="player-container" class="player-container">
            <ytd-player id="player">
              <div id="container">
                <div id="shorts-player" class="html5-video-player">
                  <video class="video-stream html5-main-video"></video>
                  <div id="ytp-caption-window-container" class="ytp-caption-window-container"></div>
                </div>
              </div>
            </ytd-player>
            <div class="player-controls"></div>
          </div>
          <div id="scrubber"></div>
        </div>
      </div>
      <div id="experiment-overlay" class="overlay">
        <yt-reel-player-overlay-view-model class="ytReelPlayerOverlayViewModelHost">
          <div class="ytReelPlayerOverlayViewModelMetadataContainer">
            <yt-reel-metapanel-view-model class="ytReelMetapanelViewModelHost"></yt-reel-metapanel-view-model>
          </div>
          <div class="ytReelPlayerOverlayViewModelActionsContainer"></div>
        </yt-reel-player-overlay-view-model>
      </div>
    </ytd-reel-video-renderer>
  </body></html>`);
  installGlobals(document, window as unknown as Window & typeof globalThis, options.url);

  const scope = document.querySelector<HTMLElement>('ytd-reel-video-renderer')!;
  const player = document.querySelector<HTMLElement>('#shorts-player')!;
  const video = player.querySelector<HTMLVideoElement>('video')!;
  const caption = player.querySelector<HTMLElement>('#ytp-caption-window-container')!;
  const topControls = document.querySelector<HTMLElement>('.player-controls')!;
  const scrubber = document.querySelector<HTMLElement>('#scrubber')!;
  const metadata = document.querySelector<HTMLElement>('.ytReelPlayerOverlayViewModelMetadataContainer')!;
  const metapanel = document.querySelector<HTMLElement>('yt-reel-metapanel-view-model')!;
  const actions = document.querySelector<HTMLElement>('.ytReelPlayerOverlayViewModelActionsContainer')!;

  const playerRect = options.playerRect || makeRect(566, 64, 452, 804);
  const metadataRect = options.metadataRect || makeRect(playerRect.left, playerRect.bottom - 84, playerRect.width, 84);
  const actionsRect = options.actionsRect || makeRect(playerRect.right, playerRect.top, 72, playerRect.height);
  const scrubberRect = options.scrubberRect || makeRect(playerRect.left, playerRect.bottom, playerRect.width, 3);
  const topControlsRect = options.topControlsRect || makeRect(playerRect.left, playerRect.top, playerRect.width, 72);

  setBounds(scope, playerRect);
  setBounds(player, playerRect);
  setBounds(video, playerRect);
  Object.defineProperties(video, {
    videoWidth: {configurable: true, value: 608},
    videoHeight: {configurable: true, value: 1080},
  });
  setBounds(topControls, topControlsRect);
  setBounds(scrubber, scrubberRect);
  setBounds(metadata, metadataRect);
  setBounds(metapanel, makeRect(metadataRect.left + 16, metadataRect.top, Math.max(100, metadataRect.width - 32), metadataRect.height - 16));
  setBounds(actions, actionsRect);

  const origBounds = window.HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(window.HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.id === VIDEO_TRANSLATION_LAYER_ID || this.id === VIDEO_SUBTITLE_SCROLL_HOST_ID
      || this.classList.contains('fluent-read-video-fallback-host') || this.classList.contains('fluent-read-video-menu-host')) {
      return makeRect(playerRect.left, playerRect.top, playerRect.width, playerRect.height);
    }
    return origBounds.call(this);
  });

  // linkedom CSSStyleDeclaration 缺少 getPropertyPriority，补齐以匹配真实浏览器 API。
  const proto = Object.getPrototypeOf(player.style);
  if (typeof proto.getPropertyPriority !== 'function') {
    Object.defineProperty(proto, 'getPropertyPriority', {
      configurable: true,
      value() { return ''; },
    });
  }

  return {document, window, scope, player, video, caption, metadata, metapanel, actions, scrubber, topControls, playerRect};
}

function mobileShortsFixture() {
  config.videoSubtitleAppearance = {...DEFAULT_VIDEO_SUBTITLE_APPEARANCE};
  config.videoSubtitleDisplayMode = 'bilingual';
  config.videoSubtitleVisible = true;
  config.on = true;
  config.videoTranslationEnabled = true;

  const {document, window} = parseHTML(`<!doctype html><html><body>
    <div id="player-container-id" class="player-container sticky-player">
      <div id="movie_player" class="html5-video-player ytp-transparent ytp-hide-controls">
        <video class="video-stream html5-main-video"></video>
        <div id="ytp-caption-window-container" class="ytp-caption-window-container"></div>
      </div>
      <div id="player-shorts-container">
        <shorts-page>
          <shorts-carousel class="ytShortsCarouselHost">
            <yt-reel-player-overlay-view-model class="ytReelPlayerOverlayViewModelHostMweb">
              <div class="ytReelPlayerOverlayViewModelMetadataContainer"></div>
              <div class="ytReelPlayerOverlayViewModelActionsContainer"></div>
            </yt-reel-player-overlay-view-model>
          </shorts-carousel>
        </shorts-page>
      </div>
    </div>
  </body></html>`);
  installGlobals(document, window as unknown as Window & typeof globalThis, 'https://m.youtube.com/shorts/wS0BjlmARAY');

  const scope = document.querySelector<HTMLElement>('#player-container-id')!;
  const player = document.querySelector<HTMLElement>('#movie_player')!;
  const video = player.querySelector<HTMLVideoElement>('video')!;
  const caption = player.querySelector<HTMLElement>('#ytp-caption-window-container')!;
  const metadata = document.querySelector<HTMLElement>('.ytReelPlayerOverlayViewModelMetadataContainer')!;
  const actions = document.querySelector<HTMLElement>('.ytReelPlayerOverlayViewModelActionsContainer')!;
  const playerRect = makeRect(0, 0, 390, 844);
  setBounds(scope, playerRect);
  setBounds(player, playerRect);
  setBounds(video, makeRect(0, 75, 390, 693));
  Object.defineProperties(video, {
    videoWidth: {configurable: true, value: 608},
    videoHeight: {configurable: true, value: 1080},
  });
  setBounds(metadata, makeRect(0, 750, 320, 94));
  setBounds(actions, makeRect(326, 420, 64, 424));
  return {document, window, scope, player, video, caption, metadata, actions};
}

function createFakeLocator(initial: VideoPlayerTarget | null) {
  let current = initial;
  const listeners = new Set<(target: VideoPlayerTarget | null) => void>();
  const locator: VideoPlayerLocator = {
    getTarget: () => current,
    sync: () => current,
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    destroy: () => { listeners.clear(); },
  };
  return {
    locator,
    setTarget(next: VideoPlayerTarget | null) {
      current = next;
      listeners.forEach(listener => listener(next));
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('youtubeControlsScope Shorts recognition', () => {
  it('识别桌面 ViewModel Shorts（无 is-active）与移动 Shorts（无 ytp-mweb-player），并排除整屏遮罩根节点', () => {
    const desktop = desktopShortsFixture();
    expect(isYoutubeShortsControlsScope(desktop.player, desktop.video)).toBe(true);
    expect(getYoutubeSubtitleControlsScope(desktop.player, desktop.video)).toBe(desktop.scope);
    expect(desktop.document.querySelector('#experiment-overlay')!.matches(YOUTUBE_SUBTITLE_CONTROLS_SELECTOR)).toBe(false);
    expect(desktop.metadata.matches(YOUTUBE_SUBTITLE_CONTROLS_SELECTOR)).toBe(true);
    expect(desktop.metapanel.matches(YOUTUBE_SUBTITLE_CONTROLS_SELECTOR)).toBe(true);
    expect(desktop.actions.matches(YOUTUBE_SUBTITLE_CONTROLS_SELECTOR)).toBe(true);
    expect(desktop.scrubber.matches(YOUTUBE_SUBTITLE_CONTROLS_SELECTOR)).toBe(true);
    expect(desktop.topControls.matches(YOUTUBE_SUBTITLE_CONTROLS_SELECTOR)).toBe(true);

    const mobile = mobileShortsFixture();
    expect(isYoutubeShortsControlsScope(mobile.player, mobile.video)).toBe(true);
    expect(getYoutubeSubtitleControlsScope(mobile.player, mobile.video)).toBe(mobile.scope);
    expect(mobile.document.querySelector('#player-shorts-container')!.matches(YOUTUBE_SUBTITLE_CONTROLS_SELECTOR)).toBe(false);
    expect(mobile.document.querySelector('shorts-carousel')!.matches(YOUTUBE_SUBTITLE_CONTROLS_SELECTOR)).toBe(false);

    // 真实移动 UA 下 Shorts 的 #movie_player 会同时携带 ytp-mweb-player，仍须识别为 Shorts 而非普通 mweb 观看页。
    mobile.player.classList.add('ytp-mweb-player');
    expect(isYoutubeShortsControlsScope(mobile.player, mobile.video)).toBe(true);
    expect(getYoutubeSubtitleControlsScope(mobile.player, mobile.video)).toBe(mobile.scope);
  });

  it('严格隔离多视频、无外层 reel 的 #shorts-player、普通 /watch 以及无 Shorts 容器的 player-container', () => {
    const desktop = desktopShortsFixture();
    const extraVideo = desktop.document.createElement('video');
    desktop.scope.appendChild(extraVideo);
    expect(isYoutubeShortsControlsScope(desktop.player, desktop.video)).toBe(false);
    expect(getYoutubeSubtitleControlsScope(desktop.player, desktop.video)).toBe(desktop.player);

    const detached = parseHTML('<div id="shorts-player" class="html5-video-player"><video></video></div>');
    const detachedPlayer = detached.document.querySelector<HTMLElement>('#shorts-player')!;
    const detachedVideo = detachedPlayer.querySelector<HTMLVideoElement>('video')!;
    expect(isYoutubeShortsControlsScope(detachedPlayer, detachedVideo)).toBe(false);
    expect(getYoutubeSubtitleControlsScope(detachedPlayer, detachedVideo)).toBe(detachedPlayer);

    const regular = parseHTML('<div id="player-container-id" class="player-container"><div id="movie_player" class="html5-video-player"><video></video></div></div>');
    const regularPlayer = regular.document.querySelector<HTMLElement>('#movie_player')!;
    const regularVideo = regularPlayer.querySelector<HTMLVideoElement>('video')!;
    expect(isYoutubeShortsControlsScope(regularPlayer, regularVideo)).toBe(false);
    expect(getYoutubeSubtitleControlsScope(regularPlayer, regularVideo)).toBe(regularPlayer);

    const mweb = parseHTML('<div id="player-container-id" class="player-container"><div id="movie_player" class="html5-video-player ytp-mweb-player"><video></video></div></div>');
    const mwebPlayer = mweb.document.querySelector<HTMLElement>('#movie_player')!;
    const mwebVideo = mwebPlayer.querySelector<HTMLVideoElement>('video')!;
    expect(isYoutubeShortsControlsScope(mwebPlayer, mwebVideo)).toBe(false);
    expect(getYoutubeSubtitleControlsScope(mwebPlayer, mwebVideo)).toBe(mweb.document.querySelector('#player-container-id'));
  });
});

describe('Shorts findVideoPlayer and subtitle overlay placement', () => {
  it('findVideoPlayer 在 Shorts 页面跳过 0×0 隐藏的 #movie_player 并选中可见 #shorts-player', () => {
    const f = desktopShortsFixture();
    const hiddenMovie = f.document.createElement('div');
    hiddenMovie.id = 'movie_player';
    hiddenMovie.className = 'html5-video-player';
    setBounds(hiddenMovie, makeRect(0, 0, 0, 0));
    f.document.body.prepend(hiddenMovie);

    expect(findVideoPlayer()).toBe(f.player);

    // 若全部播放器零尺寸，仍回退到 players[0]。
    setBounds(f.player, makeRect(0, 0, 0, 0));
    expect(findVideoPlayer()).toBe(hiddenMovie);

    // 移动 Shorts 页面没有 #shorts-player 时，选择第一个可见播放器。
    const mobile = mobileShortsFixture();
    expect(findVideoPlayer()).toBe(mobile.player);

    // 非 Shorts 页面仍选择第一个可见播放器。
    Object.defineProperty(f.window, 'location', {configurable: true, value: new URL('https://www.youtube.com/watch?v=abc')});
    installGlobals(f.document, f.window as unknown as Window & typeof globalThis, 'https://www.youtube.com/watch?v=abc');
    setBounds(f.player, f.playerRect);
    expect(findVideoPlayer()).toBe(f.player);
  });

  it('宽屏与超高屏（>600px）桌面 Shorts 将字幕抬高到元数据上方并保持在 scrollHost，避免遮挡与抖动', () => {
    for (const playerRect of [makeRect(566, 64, 452, 804), makeRect(400, 20, 720, 1280)]) {
      const f = desktopShortsFixture({playerRect});
      const overlay = getOrCreateTranslationOverlay(f.player);
      const original = getOrCreateNormalizedCaptionOverlay(f.player);
      const panel = overlay.parentElement!;
      const layer = f.document.getElementById(VIDEO_TRANSLATION_LAYER_ID)!;
      layer.classList.add(VIDEO_NORMALIZED_CAPTION_ACTIVE_CLASS);
      setBounds(layer, playerRect);
      setBounds(panel, makeRect(playerRect.left + 80, playerRect.bottom - 140, 260, 48));
      original.textContent = 'Leave the door open.';
      overlay.textContent = '把门开着。';

      syncTranslationOverlayPosition(f.caption);
      const scrollHost = f.document.getElementById(VIDEO_SUBTITLE_SCROLL_HOST_ID)!;
      expect(scrollHost).not.toBeNull();
      expect(scrollHost.parentElement).toBe(f.scope);
      expect(panel.parentElement).toBe(scrollHost);
      expect(panel.style.getPropertyValue('--fluent-read-video-subtitle-bottom')).toBe('92px');

      // 更新同区域新句时保持在 scrollHost 内且不销毁宿主。
      overlay.textContent = '然后等狼进来。';
      syncTranslationOverlayPosition(f.caption);
      expect(f.document.getElementById(VIDEO_SUBTITLE_SCROLL_HOST_ID)).toBe(scrollHost);
      expect(panel.parentElement).toBe(scrollHost);

      // 打开菜单时撤回 scrollHost，避免字幕挡住菜单。
      const menu = f.document.createElement('div');
      menu.id = 'fluent-read-video-subtitle-menu';
      menu.hidden = false;
      f.scope.appendChild(menu);
      syncTranslationOverlayPosition(f.caption);
      expect(panel.parentElement).toBe(layer);
    }
  });

  it('窄屏桌面 Shorts 与移动 Shorts 同时避开底部元数据和右侧重叠操作栏', () => {
    const f = desktopShortsFixture({
      playerRect: makeRect(26, 64, 338, 748),
      metadataRect: makeRect(26, 728, 338, 84),
      actionsRect: makeRect(298, 360, 66, 452),
    });
    const overlay = getOrCreateTranslationOverlay(f.player);
    const panel = overlay.parentElement!;
    const layer = f.document.getElementById(VIDEO_TRANSLATION_LAYER_ID)!;
    setBounds(layer, f.playerRect);
    Object.defineProperties(panel, {
      getBoundingClientRect: {configurable: true, value: () => makeRect(40, 650, 280, 60)},
      scrollHeight: {configurable: true, value: 60},
    });
    overlay.textContent = '测试短句字幕';
    syncTranslationOverlayPosition(f.caption);
    const scrollHost = f.document.getElementById(VIDEO_SUBTITLE_SCROLL_HOST_ID)!;
    expect(scrollHost.parentElement).toBe(f.scope);
    expect(panel.parentElement).toBe(scrollHost);
    expect(Number.parseFloat(panel.style.getPropertyValue('--fluent-read-video-subtitle-bottom'))).toBeGreaterThanOrEqual(92);

    const mobile = mobileShortsFixture();
    const mOverlay = getOrCreateTranslationOverlay(mobile.player);
    const mPanel = mOverlay.parentElement!;
    const mLayer = mobile.document.getElementById(VIDEO_TRANSLATION_LAYER_ID)!;
    setBounds(mLayer, makeRect(0, 0, 390, 844));
    Object.defineProperties(mPanel, {
      getBoundingClientRect: {configurable: true, value: () => makeRect(40, 680, 220, 48)},
      scrollHeight: {configurable: true, value: 48},
    });
    mOverlay.textContent = '移动端测试';
    syncTranslationOverlayPosition(mobile.caption);
    expect(mobile.document.getElementById(VIDEO_SUBTITLE_SCROLL_HOST_ID)?.parentElement).toBe(mobile.scope);
  });
});

describe('Shorts external fallbackHost and menuHost clickability', () => {
  it('将 fallback 按钮与菜单提升至 ytd-reel-video-renderer 外层宿主并避开元数据与右侧操作栏', () => {
    const f = desktopShortsFixture({
      playerRect: makeRect(26, 64, 338, 748),
      metadataRect: makeRect(26, 366, 266, 446),
      actionsRect: makeRect(292, 366, 72, 446),
    });
    // 模拟真实窄屏 Shorts：外层 MetadataContainer 拉高至半屏，内部 metapanel 精确覆盖底部元数据。
    setBounds(f.metapanel, makeRect(42, 728, 250, 68));
    Object.defineProperty(f.window, 'innerWidth', {configurable: true, value: 1440});
    Object.defineProperty(f.window, 'innerHeight', {configurable: true, value: 900});
    f.window.matchMedia = vi.fn().mockReturnValue({matches: false});
    const fake = createFakeLocator({video: f.video, player: f.player, key: 's1', fullscreen: false, interacting: true});
    const menuEl = f.document.createElement('div');
    menuEl.id = 'fluent-read-video-subtitle-menu';
    menuEl.hidden = false;

    const binding = createVideoPlayerBinding({
      locator: fake.locator,
      document: f.document,
      getState: () => ({enabled: true}),
      createButton: () => f.document.createElement('button'),
      createMenu: () => menuEl,
    });

    const fallbackHost = f.scope.querySelector<HTMLElement>('.fluent-read-video-fallback-host')!;
    const fallback = fallbackHost.querySelector<HTMLElement>(`.${VIDEO_FALLBACK_CONTROLS_CLASS}`)!;
    const menuHost = f.scope.querySelector<HTMLElement>('.fluent-read-video-menu-host')!;
    expect(fallbackHost.parentElement).toBe(f.scope);
    expect(fallback.parentElement).toBe(fallbackHost);
    expect(fallbackHost.style.getPropertyValue('z-index')).toBe('2147483646');
    expect(fallbackHost.style.getPropertyValue('pointer-events')).toBe('none');
    expect(fallback.style.getPropertyValue('opacity')).toBe('1');
    expect(fallback.style.getPropertyValue('visibility')).toBe('visible');
    expect(fallback.style.getPropertyValue('pointer-events')).toBe('auto');
    expect(fallback.style.getPropertyValue('bottom')).toBe('92px');
    expect(fallback.style.getPropertyValue('right')).toBe('80px');
    expect(f.player.getAttribute(VIDEO_FALLBACK_VISIBLE_ATTRIBUTE)).toBe('true');

    // 菜单也在外层 menuHost 中，并位于抬高后的 A中 按钮上方。
    expect(menuHost.parentElement).toBe(f.scope);
    expect(menuEl.parentElement).toBe(menuHost);
    expect(menuEl.style.getPropertyValue('bottom')).toBe('134px');
    expect(menuEl.style.getPropertyValue('right')).toBe('80px');
    expect(menuEl.style.getPropertyValue('max-height')).toBe('606px');

    // 指针移动到抬高的 fallback 区域（在右下热区外）仍应识别为目标区；远离按钮与热区后返回 false。
    setBounds(fallback, makeRect(200, 620, 38, 38));
    menuEl.hidden = true;
    const moveOnBtn = new f.window.Event('pointermove', {bubbles: true}) as PointerEvent;
    Object.defineProperties(moveOnBtn, {pointerType: {value: 'mouse'}, clientX: {value: 215}, clientY: {value: 635}});
    f.document.dispatchEvent(moveOnBtn);
    const moveOutside = new f.window.Event('pointermove', {bubbles: true}) as PointerEvent;
    Object.defineProperties(moveOutside, {pointerType: {value: 'mouse'}, clientX: {value: 100}, clientY: {value: 200}});
    f.document.dispatchEvent(moveOutside);
    const downOnBtn = new f.window.Event('pointerdown', {bubbles: true}) as PointerEvent;
    Object.defineProperties(downOnBtn, {pointerType: {value: 'mouse'}, clientX: {value: 215}, clientY: {value: 635}});
    f.document.dispatchEvent(downOnBtn);
    expect(f.player.getAttribute(VIDEO_FALLBACK_VISIBLE_ATTRIBUTE)).toBe('true');

    // 全屏仅包含 #shorts-player 时，syncMenuHost 也可直接撤回外层 fallbackHost 与 menuHost 并清除内联偏移。
    Object.defineProperty(f.document, 'fullscreenElement', {configurable: true, value: f.player});
    binding.syncMenuHost();
    expect(f.scope.querySelector('.fluent-read-video-fallback-host')).toBeNull();
    expect(fallback.parentElement).toBe(f.player);
    expect(fallback.style.getPropertyValue('bottom') || '').toBe('');
    expect(menuEl.parentElement).toBe(f.player);
    expect(menuEl.style.getPropertyValue('bottom') || '').toBe('');

    // 退出全屏重新提升到 scope，然后测试出现原生控制栏时移除 fallbackHost，以及最终销毁清理。
    Object.defineProperty(f.document, 'fullscreenElement', {configurable: true, value: null});
    binding.sync();
    expect(f.scope.querySelector('.fluent-read-video-fallback-host')).not.toBeNull();

    // 原有 menu 内联样式在恢复时保留。
    menuEl.style.setProperty('bottom', '50px');
    menuEl.style.setProperty('right', '10px');
    menuEl.style.setProperty('max-height', '300px');
    binding.syncMenuHost();

    // 外部隐藏交互时内联样式切回不可见。
    fake.setTarget({video: f.video, player: f.player, key: 's1', fullscreen: false, interacting: false});
    const outEvt = new f.window.Event('pointerout', {bubbles: true});
    Object.defineProperty(outEvt, 'target', {value: f.player});
    f.document.dispatchEvent(outEvt);
    expect(fallback.style.getPropertyValue('opacity')).toBe('0');
    expect(fallback.style.getPropertyValue('pointer-events')).toBe('none');

    // 宿主节点出现原生 .ytp-right-controls 时移除 fallbackHost；若 fallback 已被移回 player 也不会误覆盖。
    const nativeRight = f.document.createElement('div');
    nativeRight.className = 'ytp-right-controls';
    f.player.appendChild(nativeRight);
    f.player.appendChild(fallback);
    binding.sync();
    expect(f.scope.querySelector('.fluent-read-video-fallback-host')).toBeNull();

    binding.destroy();
    expect(f.scope.querySelector('.fluent-read-video-fallback-host')).toBeNull();
    expect(f.scope.querySelector('.fluent-read-video-menu-host')).toBeNull();
  });

  it('在播放器尺寸无效或 base 矩形无效时安全跳过 fallbackHost 创建/对齐', () => {
    const f = desktopShortsFixture();
    Object.defineProperty(f.window, 'innerWidth', {configurable: true, value: 1440});
    f.window.matchMedia = vi.fn().mockReturnValue({matches: false});
    setBounds(f.player, makeRect(0, 0, 0, 0));
    const fake = createFakeLocator({video: f.video, player: f.player, key: 's0', fullscreen: false, interacting: true});
    const binding = createVideoPlayerBinding({
      locator: fake.locator,
      document: f.document,
      getState: () => ({enabled: true}),
      createButton: () => f.document.createElement('button'),
    });
    expect(f.scope.querySelector('.fluent-read-video-fallback-host')).toBeNull();
    binding.destroy();

    const f2 = desktopShortsFixture();
    Object.defineProperty(f2.window, 'innerWidth', {configurable: true, value: 1440});
    f2.window.matchMedia = vi.fn().mockReturnValue({matches: false});
    const orig = f2.window.HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(f2.window.HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('fluent-read-video-fallback-host')) return makeRect(0, 0, 0, 0);
      return orig.call(this);
    });
    const fake2 = createFakeLocator({video: f2.video, player: f2.player, key: 's2', fullscreen: false, interacting: true});
    const binding2 = createVideoPlayerBinding({
      locator: fake2.locator,
      document: f2.document,
      getState: () => ({enabled: true}),
      createButton: () => f2.document.createElement('button'),
    });
    expect(f2.scope.querySelector('.fluent-read-video-fallback-host')).not.toBeNull();
    binding2.destroy();
  });

  it('在 fallbackHost 被外部移除后通过 MutationObserver 自动恢复，并支持 fallback 已有内联菜单样式回退', async () => {
    const f = desktopShortsFixture();
    Object.defineProperty(f.window, 'innerWidth', {configurable: true, value: 1440});
    f.window.matchMedia = vi.fn().mockReturnValue({matches: false});
    const fake = createFakeLocator({video: f.video, player: f.player, key: 's3', fullscreen: false, interacting: true});
    const menuEl = f.document.createElement('div');
    menuEl.id = 'fluent-read-video-subtitle-menu';
    menuEl.style.setProperty('bottom', '40px');
    menuEl.style.setProperty('right', '8px');
    menuEl.style.setProperty('max-height', '500px');
    const binding = createVideoPlayerBinding({
      locator: fake.locator,
      document: f.document,
      getState: () => ({enabled: true}),
      createButton: () => f.document.createElement('button'),
      createMenu: () => menuEl,
    });
    const fallbackHost = f.scope.querySelector<HTMLElement>('.fluent-read-video-fallback-host')!;
    // 将 fallbackHost 误挂回 player 内（仍在 scope 内），验证 MutationObserver 仍会重新提升至 scope。
    f.player.appendChild(fallbackHost);
    await Promise.resolve();
    expect(f.scope.querySelector('.fluent-read-video-fallback-host')?.parentElement).toBe(f.scope);
    binding.destroy();
    expect(menuEl.style.getPropertyValue('bottom')).toBe('40px');
    expect(menuEl.style.getPropertyValue('right')).toBe('8px');
    expect(menuEl.style.getPropertyValue('max-height')).toBe('500px');
  });

  it('真实移动 UA（带 ytp-mweb-player）Shorts 正确提升 fallbackHost，且按钮左移避开竖向操作栏并抬高避开底部 metapanel', () => {
    const m = mobileShortsFixture();
    m.player.classList.add('ytp-mweb-player');
    const metapanel = m.document.createElement('yt-reel-metapanel-view-model');
    m.metadata.appendChild(metapanel);
    setBounds(m.metadata, makeRect(0, 757, 326, 87));
    setBounds(metapanel, makeRect(16, 757, 310, 68));
    setBounds(m.actions, makeRect(326, 593, 64, 248));
    const orig = m.window.HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(m.window.HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('fluent-read-video-fallback-host')) return makeRect(0, 0, 390, 844);
      return orig.call(this);
    });
    const proto = Object.getPrototypeOf(m.player.style);
    if (typeof proto.getPropertyPriority !== 'function') {
      Object.defineProperty(proto, 'getPropertyPriority', {configurable: true, value() { return ''; }});
    }
    Object.defineProperty(m.window, 'innerWidth', {configurable: true, value: 390});
    m.window.matchMedia = vi.fn().mockReturnValue({matches: true});
    const fake = createFakeLocator({video: m.video, player: m.player, key: 'm1', fullscreen: false, interacting: true});
    const binding = createVideoPlayerBinding({
      locator: fake.locator,
      document: m.document,
      getState: () => ({enabled: true}),
      createButton: () => m.document.createElement('button'),
    });
    const fallbackHost = m.scope.querySelector<HTMLElement>('.fluent-read-video-fallback-host')!;
    const fallback = fallbackHost.querySelector<HTMLElement>(`.${VIDEO_FALLBACK_CONTROLS_CLASS}`)!;
    expect(fallbackHost.parentElement).toBe(m.scope);
    expect(fallback.style.getPropertyValue('right')).toBe('72px');
    expect(fallback.style.getPropertyValue('bottom')).toBe('95px');
    binding.destroy();
  });
});
