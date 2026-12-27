/**
 * @file tests/youtubeShortsCaptions.test.ts
 * 文件职责：验证 YouTube Shorts 字幕桥预加载回放、无 [is-active] 视图定位、复用节点 SPA 切视频与双行滚动 ASR 去重。
 * 主要内容：覆盖 timedtext v 参数同源缓存与回放、#shorts-player 与隐藏 #movie_player 共存选择、视口相交与 onPlay 切换、runtime 导航事件/防误擦除与 scoped CC 按钮/字幕容器、以及 getYoutubeVideoId 与 Rolling 字幕去重边界。
 * 模块边界：仅使用 linkedom 和内存桩端口，不启动浏览器或发起真实网络请求。
 */
import {afterEach, describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';

const runtimePorts = vi.hoisted(() => ({
  config: {} as Record<string, unknown>,
  subscribers: new Set<(value: unknown) => void>(),
  translate: vi.fn(),
  annotate: vi.fn(),
  send: vi.fn(),
  fetch: vi.fn(),
  patch: vi.fn(),
}));
vi.mock('@/src/services/config/store', () => ({
  config: runtimePorts.config,
  subscribeConfig: (listener: (value: unknown) => void) => {
    runtimePorts.subscribers.add(listener);
    return () => runtimePorts.subscribers.delete(listener);
  },
  requestConfigPatch: async (patch: Record<string, unknown>) => {
    runtimePorts.patch(patch);
    Object.assign(runtimePorts.config, patch);
    for (const listener of [...runtimePorts.subscribers]) listener(runtimePorts.config);
  },
}));
vi.mock('@/src/services/translation/client', () => ({
  translateVideoText: runtimePorts.translate,
  translateVideoTextBatch: (texts: string[]) => Promise.all(texts.map(text => runtimePorts.translate(text))),
}));
vi.mock('@/src/features/video-subtitle/content/readingAnnotationClient', () => ({
  annotateVideoReading: runtimePorts.annotate,
  annotateVideoReadingBatch: (items: ReadonlyArray<{text: string; language: string}>, signal: AbortSignal) =>
    Promise.all(items.map(async item => ({ok: true as const, result: await runtimePorts.annotate(item.text, item.language, signal)}))),
}));
vi.mock('@/src/platform/browser/runtimeMessages', () => ({sendRuntimeMessage: runtimePorts.send}));
vi.mock('webextension-polyfill', () => ({default: {runtime: {getURL: (path: string) => 'chrome-extension://fixture/' + path, sendMessage: vi.fn(async () => ({}))}}}));
vi.mock('@/src/platform/storage/downloadProgress', () => ({watchContentDownloadProgress: vi.fn(() => () => undefined)}));
vi.mock('@/src/ui/i18n', () => ({
  useUiI18n: () => ({t: (key: string) => key}),
  createUiI18nPlugin: () => ({install() {}}),
}));
vi.mock('@/src/features/reading-assistant/ui/answer/public', () => ({ReadingAnswer: {render: () => null}}));
vi.mock('@/src/features/reading-assistant/public', () => ({streamReading: vi.fn()}));

import {Config} from '@/src/core/config/model';
import {
  YOUTUBE_BRIDGE_REPLAY_EVENT,
  YOUTUBE_TIMED_TEXT_MESSAGE,
  createYoutubeTimedTextPayload,
  installYoutubeTimedTextBridgeCore,
  isYoutubeTimedTextUrl,
  type YoutubeBridgeEventTarget,
  type YoutubeBridgeMethodSlot,
  type YoutubeBridgePayload,
  type YoutubeFetchPort,
  type YoutubeTimedTextBridgeEnvironment,
  type YoutubeXhrOpenPort,
  type YoutubeXhrPort,
  type YoutubeXhrSendPort,
} from '@/src/features/video-subtitle/content/youtubeTimedTextBridgeCore';
import {createVideoPlayerLocator, getVideoPlayerForVideo} from '@/src/features/video-subtitle/content/videoPlayerLocator';
import {finalizeVideoSubtitleCues, getYoutubeVideoId} from '@/src/features/video-subtitle/content/youtubeSubtitleData';
import {mountVideoSubtitleTranslation} from '@/src/features/video-subtitle/content/runtime';
import {createRuntimeTranslationPipeline} from '@/src/features/video-subtitle/content/runtimeTranslationPipeline';
import {registerAllUiLanguageBundles} from './helpers/uiLanguageBundles';

registerAllUiLanguageBundles();

class FakeTarget implements YoutubeBridgeEventTarget {
  readonly listeners = new Map<string, Set<(event?: {persisted?: boolean}) => void>>();
  addEventListener(type: string, listener: (event?: {persisted?: boolean}) => void) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, listener: (event?: {persisted?: boolean}) => void) {
    this.listeners.get(type)?.delete(listener);
  }
  dispatch(type: string) {
    for (const listener of [...this.listeners.get(type) ?? []]) listener();
  }
}

function makeSlot<T extends (...args: never[]) => unknown>(initial: T): YoutubeBridgeMethodSlot<T> {
  let value = initial;
  return {get: () => value, set: (next) => { value = next; }};
}

async function flushMicrotasks(turns = 8) {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({})} as DOMRect;
}

function setRect(el: Element, value: DOMRect) {
  Object.defineProperty(el, 'getBoundingClientRect', {configurable: true, value: () => value});
  Object.defineProperty(el, 'offsetWidth', {configurable: true, value: value.width});
  Object.defineProperty(el, 'offsetHeight', {configurable: true, value: value.height});
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  runtimePorts.subscribers.clear();
});

describe('YouTube Shorts timedtext preload capture & replay', () => {
  it('captures preloaded next-Short timedtext with v param, defers posting until swipe, and replays on matching videoId', async () => {
    let href = 'https://www.youtube.com/shorts/shortA12345';
    const posts: YoutubeBridgePayload[] = [];
    const pageEvents = new FakeTarget();
    const documentEvents = new FakeTarget();
    const originalFetch = vi.fn(async () => ({clone: () => ({text: async () => ''})})) as unknown as YoutubeFetchPort;
    const originalOpen = vi.fn(function (this: YoutubeXhrPort) { return this; }) as unknown as YoutubeXhrOpenPort;
    const originalSend = vi.fn(function (this: YoutubeXhrPort) { return this; }) as unknown as YoutubeXhrSendPort;
    const fetchSlot = makeSlot(originalFetch);
    const env: YoutubeTimedTextBridgeEnvironment = {
      stateHost: {},
      resourcePolicy: {
        matches: isYoutubeTimedTextUrl,
        payload: createYoutubeTimedTextPayload,
        replayLatest: true,
      },
      fetch: fetchSlot,
      xhrOpen: makeSlot(originalOpen),
      xhrSend: makeSlot(originalSend),
      pageEvents,
      documentEvents,
      getHref: () => href,
      getOrigin: () => 'https://www.youtube.com',
      postMessage: (payload) => posts.push(payload),
    };
    const dispose = installYoutubeTimedTextBridgeCore(env);
    try {
      // 1) Preload Short B timedtext while URL is still Short A -> cached silently, not posted yet.
      (originalFetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        clone: () => ({text: async () => '{"events":[{"tStartMs":0,"dDurationMs":1000,"segs":[{"utf8":"Short B"}]}]}'}),
      });
      await fetchSlot.get().call({}, 'https://www.youtube.com/api/timedtext?v=shortB12345&lang=en');
      await flushMicrotasks();
      expect(posts).toHaveLength(0);

      // 2) Swipe to Short B -> replay delivers Short B's preloaded timedtext immediately.
      href = 'https://www.youtube.com/shorts/shortB12345';
      documentEvents.dispatch(YOUTUBE_BRIDGE_REPLAY_EVENT);
      expect(posts).toHaveLength(1);
      expect(posts[0]).toMatchObject({url: expect.stringContaining('v=shortB12345')});

      // 3) Switching to Short C does NOT replay Short B's timedtext.
      posts.length = 0;
      href = 'https://www.youtube.com/shorts/shortC12345';
      documentEvents.dispatch(YOUTUBE_BRIDGE_REPLAY_EVENT);
      expect(posts).toHaveLength(0);

      // 4) In-flight timedtext starting on Short B and completing after URL switches to Short C is cached for B.
      let resolveText!: (value: string) => void;
      (originalFetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        clone: () => ({text: () => new Promise<string>(resolve => { resolveText = resolve; })}),
      });
      await fetchSlot.get().call({}, 'https://www.youtube.com/api/timedtext?v=shortB12345&lang=en&fmt=json3');
      href = 'https://www.youtube.com/shorts/shortC12345';
      resolveText('{"events":[{"tStartMs":0,"dDurationMs":1000,"segs":[{"utf8":"B late"}]}]}');
      await flushMicrotasks();
      expect(posts).toHaveLength(0);
      href = 'https://www.youtube.com/shorts/shortB12345';
      documentEvents.dispatch(YOUTUBE_BRIDGE_REPLAY_EVENT);
      expect(posts.some(p => 'responseText' in p && p.responseText.includes('B late'))).toBe(true);

      // 4b) Current-Short timedtext with matching v param posts immediately without waiting for replay.
      posts.length = 0;
      (originalFetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        clone: () => ({text: async () => '{"events":[{"tStartMs":0,"dDurationMs":1000,"segs":[{"utf8":"B live"}]}]}'}),
      });
      await fetchSlot.get().call({}, 'https://www.youtube.com/api/timedtext?v=shortB12345&lang=en&live=1');
      await flushMicrotasks();
      expect(posts.some(p => 'responseText' in p && p.responseText.includes('B live'))).toBe(true);

      // 5) Malformed URLs do not throw and cross-origin is rejected.
      posts.length = 0;
      let resolveCross!: (value: string) => void;
      (originalFetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        clone: () => ({text: () => new Promise<string>(resolve => { resolveCross = resolve; })}),
      });
      await fetchSlot.get().call({}, 'https://www.youtube.com/api/timedtext?v=shortB12345&lang=en');
      href = 'not-a-valid-url';
      resolveCross('{"events":[]}');
      await flushMicrotasks();
      expect(posts).toHaveLength(0);
      // Direct malformed timedtext URL falls back cleanly to isSamePage.
      href = 'https://www.youtube.com/shorts/shortB12345';
      (originalFetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        clone: () => ({text: async () => '{"events":[]}'}),
      });
      await fetchSlot.get().call({}, 'http://[bad-url');
      await flushMicrotasks();
      expect(posts).toHaveLength(0);
      // Direct timedtext URL without ?v= uses isSamePage and hits empty videoId branch cleanly.
      (originalFetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        clone: () => ({text: async () => '{"events":[{"tStartMs":0,"dDurationMs":1000,"segs":[{"utf8":"no v"}]}]}'}),
      });
      await fetchSlot.get().call({}, 'https://www.youtube.com/api/timedtext?lang=en');
      await flushMicrotasks();
      expect(posts.some(p => 'responseText' in p && p.responseText.includes('no v'))).toBe(true);
      // Calling getTimedTextVideoId with malformed baseHref via XHR catch branch (valid on open, invalid on send).
      posts.length = 0;
      href = 'https://www.youtube.com/shorts/shortB12345';
      const xhr = {
        responseText: '{"events":[{"tStartMs":0,"dDurationMs":1000,"segs":[{"utf8":"bad"}]}]}',
        listeners: new Map<string, Array<() => void>>(),
        addEventListener(type: string, cb: () => void) {
          this.listeners.set(type, [...(this.listeners.get(type) ?? []), cb]);
        },
        emit(type: string) {
          for (const cb of this.listeners.get(type) ?? []) cb();
        },
      };
      env.xhrOpen.get().call(xhr as unknown as YoutubeXhrPort, 'GET', '/api/timedtext?v=shortB12345&lang=en');
      href = 'not-a-valid-url';
      env.xhrSend.get().call(xhr as unknown as YoutubeXhrPort);
      xhr.emit('load');
      expect(posts).toHaveLength(0);
    } finally {
      dispose();
    }
  });
});

describe('YouTube Shorts player locator (no [is-active] required)', () => {
  it('picks visible #shorts-player over hidden 0x0 #movie_player and off-screen reels', () => {
    const {document, window} = parseHTML(
      '<!doctype html><body>'
      + '<div id="movie_player" class="html5-video-player"><video id="hidden-watch"></video></div>'
      + '<ytd-reel-video-renderer id="reel-offscreen"><div id="shorts-off"><video id="v-off"></video></div></ytd-reel-video-renderer>'
      + '<ytd-reel-video-renderer id="reel-visible"><div id="shorts-player" class="html5-video-player"><video id="v-active"></video></div></ytd-reel-video-renderer>'
      + '</body>',
    );
    const view = new Proxy(window, {
      get(target, prop, receiver) {
        if (prop === 'location') return new URL('https://www.youtube.com/shorts/wS0BjlmARAY');
        if (prop === 'innerWidth') return 1440;
        if (prop === 'innerHeight') return 900;
        return Reflect.get(target, prop, receiver);
      },
    }) as Window;
    vi.stubGlobal('window', view);
    vi.stubGlobal('document', document);
    vi.stubGlobal('Element', window.Element);
    vi.stubGlobal('HTMLVideoElement', window.HTMLVideoElement);
    vi.stubGlobal('MutationObserver', class { observe() {} disconnect() {} });

    const vHidden = document.getElementById('hidden-watch') as HTMLVideoElement;
    const vOff = document.getElementById('v-off') as HTMLVideoElement;
    const vActive = document.getElementById('v-active') as HTMLVideoElement;
    setRect(vHidden, rect(0, 0, 0, 0));
    setRect(vOff, rect(500, -1000, 452, 804));
    setRect(vActive, rect(500, 48, 452, 804));

    const locator = createVideoPlayerLocator({document, window: view});
    const picked = locator.sync();
    expect(picked?.video).toBe(vActive);
    expect(picked?.player.id).toBe('shorts-player');

    // Legacy #shorts-player without .html5-video-player still resolves.
    document.getElementById('shorts-player')!.className = '';
    expect(getVideoPlayerForVideo(vActive, view).id).toBe('shorts-player');

    // Moving vActive off-screen and bringing vOff into viewport switches away from stale selected.key.
    setRect(vActive, rect(500, -1000, 452, 804));
    setRect(vOff, rect(500, 48, 452, 804));
    expect(locator.sync()?.video).toBe(vOff);

    // pointerover on Shorts must not pin lastInteraction; pointerdown and onPlay switch immediately.
    setRect(vActive, rect(500, 48, 452, 804));
    Object.defineProperty(vOff, 'paused', {configurable: true, value: false});
    Object.defineProperty(vOff, 'ended', {configurable: true, value: false});
    vActive.dispatchEvent(new window.Event('pointerover', {bubbles: true}));
    expect(locator.getTarget()?.video).toBe(vOff);
    vActive.dispatchEvent(new window.Event('play', {bubbles: true}));
    expect(locator.getTarget()?.video).toBe(vActive);

    // Off-screen play event is ignored.
    setRect(vOff, rect(500, -1000, 452, 804));
    vOff.dispatchEvent(new window.Event('play', {bubbles: true}));
    expect(locator.getTarget()?.video).toBe(vActive);

    // pointerdown selects within visible pool.
    setRect(vOff, rect(500, 48, 452, 804));
    vOff.dispatchEvent(new window.Event('pointerdown', {bubbles: true}));
    expect(locator.getTarget()?.video).toBe(vOff);

    // Legacy [is-active] attribute takes precedence when present.
    document.getElementById('reel-visible')!.setAttribute('is-active', '');
    expect(locator.sync()?.video).toBe(vActive);
    locator.destroy();
  });

  it('handles zero viewport dimensions, non-shorts visible fallback, and off-screen-only fallback', () => {
    const {document, window} = parseHTML('<!doctype html><body><div class="plain"><video id="v1"></video></div></body>');
    const view = new Proxy(window, {
      get(target, prop, receiver) {
        if (prop === 'location') return new URL('https://www.youtube.com/shorts/abc123');
        if (prop === 'innerWidth') return 0;
        if (prop === 'innerHeight') return 0;
        return Reflect.get(target, prop, receiver);
      },
    }) as Window;
    vi.stubGlobal('window', view);
    vi.stubGlobal('document', document);
    vi.stubGlobal('Element', window.Element);
    vi.stubGlobal('HTMLVideoElement', window.HTMLVideoElement);
    vi.stubGlobal('MutationObserver', class { observe() {} disconnect() {} });
    const v1 = document.getElementById('v1') as HTMLVideoElement;
    setRect(v1, rect(0, 0, 390, 693));
    const locator = createVideoPlayerLocator({document, window: view});
    expect(locator.sync()?.video).toBe(v1);
    locator.destroy();

    // All candidates off-screen falls back to connected; paused vs playing chooses playing candidate; activeElement picks focused candidate.
    const off = parseHTML('<!doctype html><body><div id="shorts-player"><video id="va"></video></div><div class="plain"><video id="vb"></video></div></body>');
    const offView = new Proxy(off.window, {
      get(target, prop, receiver) {
        if (prop === 'location') return new URL('https://www.youtube.com/shorts/abc123');
        if (prop === 'innerWidth') return 1440;
        if (prop === 'innerHeight') return 900;
        return Reflect.get(target, prop, receiver);
      },
    }) as Window;
    const va = off.document.getElementById('va') as HTMLVideoElement;
    const vb = off.document.getElementById('vb') as HTMLVideoElement;
    setRect(va, rect(0, -1000, 452, 804));
    setRect(vb, rect(0, -1000, 452, 804));
    Object.defineProperty(va, 'paused', {configurable: true, value: true});
    Object.defineProperty(vb, 'paused', {configurable: true, value: false});
    Object.defineProperty(vb, 'ended', {configurable: true, value: false});
    const offLocator = createVideoPlayerLocator({document: off.document, window: offView});
    expect(offLocator.sync()?.video).toBe(va);
    setRect(va, rect(0, 40, 452, 804));
    setRect(vb, rect(0, 40, 452, 804));
    Object.defineProperty(off.document, 'activeElement', {configurable: true, value: vb});
    expect(offLocator.sync()?.video).toBe(va);
    off.document.getElementById('shorts-player')!.id = 'other-a';
    expect(offLocator.sync()?.video).toBe(vb);
    // Playing non-shorts candidate beats paused candidate when no Shorts players exist.
    Object.defineProperty(off.document, 'activeElement', {configurable: true, value: null});
    const offLocator2 = createVideoPlayerLocator({document: off.document, window: offView});
    expect(offLocator2.sync()?.video).toBe(vb);
    // 0x0 rect (with non-zero offsetWidth/Height) hits intersectsViewport width/height <= 0 guard cleanly on play.
    Object.defineProperty(va, 'getBoundingClientRect', {configurable: true, value: () => rect(0, 0, 0, 0)});
    Object.defineProperty(va, 'offsetWidth', {configurable: true, value: 452});
    Object.defineProperty(va, 'offsetHeight', {configurable: true, value: 804});
    va.dispatchEvent(new off.window.Event('play', {bubbles: true}));
    expect(offLocator2.getTarget()?.video).toBe(vb);
    offLocator.destroy();
    offLocator2.destroy();
  });
});

describe('youtubeSubtitleData Shorts ID & rolling multi-line ASR dedupe', () => {
  it('rejects bare /shorts/ and extra path segments while keeping ?v= preference', () => {
    expect(getYoutubeVideoId({hostname: 'www.youtube.com', pathname: '/shorts/', search: ''})).toBe('');
    expect(getYoutubeVideoId({hostname: 'www.youtube.com', pathname: '/shorts/id/extra', search: ''})).toBe('');
    expect(getYoutubeVideoId({hostname: 'www.youtube.com', pathname: '/shorts/wS0BjlmARAY', search: ''})).toBe('wS0BjlmARAY');
    expect(getYoutubeVideoId({hostname: 'www.youtube.com', pathname: '/shorts/short-id/', search: '?v=preferred-id'})).toBe('preferred-id');
  });

  it('deduplicates overlapping 2-line rolling cues beyond 120ms and remains idempotent', () => {
    const raw = [
      {startMs: 0, durationMs: 2000, text: 'first and leave the door open.\nNow, the'},
      {startMs: 1500, durationMs: 2000, text: 'Now, the\nwolf steps inside.'},
      {startMs: 3200, durationMs: 1800, text: 'wolf steps inside.\nAnd traps himself.'},
      {startMs: 8000, durationMs: 1500, text: 'And traps himself.\nToo far apart.'},
    ];
    const finalized = finalizeVideoSubtitleCues(raw);
    expect(finalized.map(c => c.text)).toEqual([
      'first and leave the door open.\nNow, the',
      'wolf steps inside.',
      'And traps himself.',
      'And traps himself.\nToo far apart.',
    ]);
    expect(finalizeVideoSubtitleCues(finalized)).toEqual(finalized);
  });
});

describe('runtime.ts & runtimeTranslationPipeline.ts Shorts scoping & swipe lifecycle', () => {
  it('scopes caption container and subtitles button to #shorts-player and survives timedtext arriving before 1s tick', async () => {
    vi.useFakeTimers();
    Object.assign(runtimePorts.config, new Config(), {
      on: true, to: 'zh-Hans', from: 'en', videoTranslationEnabled: true, videoSubtitleVisible: true,
      videoSubtitleDisplayMode: 'bilingual', videoSubtitleOffsetMs: 0,
    });
    runtimePorts.translate.mockReset().mockImplementation(async (s: string) => `译:${s}`);
    runtimePorts.send.mockReset().mockResolvedValue({success: true, hit: false});
    runtimePorts.fetch.mockReset().mockImplementation(async () => new Response('{}'));

    const {document, window} = parseHTML(
      '<!doctype html><html><head></head><body>'
      + '<div id="movie_player" class="html5-video-player"><video id="hidden-v"></video><button class="ytp-subtitles-button" aria-pressed="false"></button><div class="ytp-caption-window-container"><span class="ytp-caption-segment">STALE</span></div></div>'
      + '<ytd-reel-video-renderer id="reel-video-renderer"><div id="shorts-player" class="html5-video-player"><video class="html5-main-video" id="shorts-v"></video><div class="ytp-right-controls"><button class="ytp-subtitles-button" aria-pressed="true"></button></div><div id="ytp-caption-window-container"><span class="ytp-caption-segment">Hello Short</span></div></div></ytd-reel-video-renderer>'
      + '</body></html>',
    );
    const hiddenV = document.getElementById('hidden-v') as HTMLVideoElement;
    const shortsV = document.getElementById('shorts-v') as HTMLVideoElement;
    const shortsPlayer = document.getElementById('shorts-player')!;
    setRect(hiddenV, rect(0, 0, 0, 0));
    setRect(shortsV, rect(500, 48, 452, 804));
    setRect(shortsPlayer, rect(500, 48, 452, 804));
    Object.defineProperties(shortsV, {
      src: {configurable: true, value: 'blob:shorts-shared'},
      currentSrc: {configurable: true, value: 'blob:shorts-shared'},
      currentTime: {configurable: true, value: 0.5},
      duration: {configurable: true, value: 30},
      paused: {configurable: true, value: true},
      ended: {configurable: true, value: false},
      seeking: {configurable: true, value: false},
      playbackRate: {configurable: true, value: 1},
      textTracks: {configurable: true, value: Object.assign(new window.EventTarget(), {length: 0})},
    });
    Object.defineProperty(Object.getPrototypeOf(document.createElement('div').style), 'getPropertyPriority', {configurable: true, value: () => ''});
    const liveLocation = new URL('https://www.youtube.com/shorts/shortA12345');
    Object.defineProperty(window, 'location', {configurable: true, value: liveLocation});
    Object.defineProperty(window, 'innerWidth', {configurable: true, value: 1440});
    Object.defineProperty(window, 'innerHeight', {configurable: true, value: 900});
    Object.defineProperty(window, 'getComputedStyle', {configurable: true, value: () => ({display: 'block', visibility: 'visible', opacity: '1', position: 'relative'})});

    const NativeObserver = window.MutationObserver;
    class SubscribedObserver {
      private readonly registrations = new Map<Node, MutationObserverInit>();
      private readonly observer: MutationObserver;
      private connected = false;
      constructor(callback: MutationCallback) {
        this.observer = new NativeObserver(records => {
          if (!this.connected) return;
          const delivered = records.filter(record => record.type !== 'attributes' || [...this.registrations].some(([target, options]) =>
            options.attributes && (target === record.target || (options.subtree && target.contains(record.target)))
            && (!options.attributeFilter || options.attributeFilter.includes(record.attributeName!))));
          if (delivered.length) callback(delivered, this as unknown as MutationObserver);
        });
      }
      observe(target: Node, options: MutationObserverInit) { this.connected = true; this.registrations.set(target, {...options}); this.observer.observe(target, {...options}); }
      disconnect() { this.connected = false; this.registrations.clear(); this.observer.disconnect(); }
      takeRecords() { return this.observer.takeRecords(); }
    }
    vi.stubGlobal('document', document);
    vi.stubGlobal('window', window);
    for (const name of ['Node', 'Element', 'HTMLElement', 'HTMLButtonElement', 'HTMLVideoElement', 'HTMLStyleElement', 'CustomEvent']) {
      vi.stubGlobal(name, window[name as keyof typeof window]);
    }
    vi.stubGlobal('MutationObserver', SubscribedObserver);
    vi.stubGlobal('getComputedStyle', window.getComputedStyle);
    vi.stubGlobal('fetch', runtimePorts.fetch);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    const raf = (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 16);
    const caf = (id: number) => clearTimeout(id);
    Object.defineProperty(window, 'requestAnimationFrame', {configurable: true, value: raf});
    Object.defineProperty(window, 'cancelAnimationFrame', {configurable: true, value: caf});
    vi.stubGlobal('requestAnimationFrame', raf);
    vi.stubGlobal('cancelAnimationFrame', caf);

    const emitMsg = (data: unknown) => {
      const event = new window.Event('message');
      Object.defineProperties(event, {source: {value: window}, origin: {value: window.location.origin}, data: {value: data}});
      window.dispatchEvent(event);
    };
    const setUrl = (next: string) => { liveLocation.href = next; };
    const replayCalls: string[] = [];
    const onReplay = () => replayCalls.push(liveLocation.pathname);
    document.addEventListener(YOUTUBE_BRIDGE_REPLAY_EVENT, onReplay);
    const dispose = mountVideoSubtitleTranslation();
    try {
      await flushMicrotasks();
      expect(replayCalls).toEqual(['/shorts/shortA12345']);

      // Simulate swipe to Short B reusing exact same #shorts-player & <video> node.
      // Timedtext arrives BEFORE 1s syncPlayerUi interval fires!
      setUrl('https://www.youtube.com/shorts/shortB12345');
      emitMsg({
        source: 'fluent-read',
        type: YOUTUBE_TIMED_TEXT_MESSAGE,
        url: 'https://www.youtube.com/api/timedtext?v=shortB12345&lang=en&fmt=json3',
        responseText: JSON.stringify({events: [{tStartMs: 0, dDurationMs: 2000, segs: [{utf8: 'Hello Short'}]}]}),
      });
      await flushMicrotasks();
      expect(replayCalls).toEqual(['/shorts/shortA12345', '/shorts/shortB12345']);

      // Advance 1s interval: Short B MUST NOT be wiped.
      await vi.advanceTimersByTimeAsync(1100);
      await flushMicrotasks();
      expect(document.getElementById('fluent-read-video-subtitle-original')?.textContent).toBe('Hello Short');

      // yt-navigate-finish triggers immediate transition + replay to Short C.
      setUrl('https://www.youtube.com/shorts/shortC12345');
      window.dispatchEvent(new window.Event('yt-navigate-finish'));
      await flushMicrotasks();
      expect(replayCalls).toEqual(['/shorts/shortA12345', '/shorts/shortB12345', '/shorts/shortC12345']);

      // popstate back to Short B also replays immediately.
      setUrl('https://www.youtube.com/shorts/shortB12345');
      window.dispatchEvent(new window.Event('popstate'));
      await flushMicrotasks();
      expect(replayCalls).toEqual(['/shorts/shortA12345', '/shorts/shortB12345', '/shorts/shortC12345', '/shorts/shortB12345']);

      // Unchanged URL on yt-navigate-finish does not re-dispatch replay.
      window.dispatchEvent(new window.Event('yt-navigate-finish'));
      await flushMicrotasks();
      expect(replayCalls).toEqual(['/shorts/shortA12345', '/shorts/shortB12345', '/shorts/shortC12345', '/shorts/shortB12345']);

      // Adjusted timeline uses #shorts-player CC button (ignoring hidden #movie_player aria-pressed="false").
      runtimePorts.config.videoSubtitleOffsetMs = 500;
      for (const listener of [...runtimePorts.subscribers]) listener(runtimePorts.config);
      emitMsg({
        source: 'fluent-read',
        type: YOUTUBE_TIMED_TEXT_MESSAGE,
        url: 'https://www.youtube.com/api/timedtext?v=shortB12345&lang=en&fmt=json3',
        responseText: JSON.stringify({events: [{tStartMs: 0, dDurationMs: 2000, segs: [{utf8: 'Offset cue'}]}]}),
      });
      await flushMicrotasks();
      Object.defineProperty(shortsV, 'currentTime', {configurable: true, value: 1});
      shortsV.dispatchEvent(new window.Event('timeupdate', {bubbles: true}));
      await flushMicrotasks();
      expect(document.getElementById('fluent-read-video-subtitle-original')?.textContent).toBe('Offset cue');

      // Flipping #shorts-player CC button off clears adjusted caption.
      const shortsCc = shortsPlayer.querySelector('.ytp-subtitles-button')!;
      shortsCc.setAttribute('aria-pressed', 'false');
      shortsV.dispatchEvent(new window.Event('timeupdate', {bubbles: true}));
      await flushMicrotasks();
      expect(document.getElementById('fluent-read-video-subtitle-original')?.textContent || '').toBe('');

      // Missing #shorts-player CC button safely resolves to null.
      shortsCc.remove();
      shortsV.dispatchEvent(new window.Event('timeupdate', {bubbles: true}));
      await flushMicrotasks();

      // Media subtitle page transition branch updates page key without clearing.
      setUrl('https://x.com/user/status/999');
      await vi.advanceTimersByTimeAsync(1100);
      await flushMicrotasks();

      // Leaving YouTube video page ignores yt-navigate-finish cleanly; 1s sync covers non-YouTube transition branch.
      setUrl('https://www.youtube.com/');
      window.dispatchEvent(new window.Event('yt-navigate-finish'));
      await vi.advanceTimersByTimeAsync(1100);
      await flushMicrotasks();
      expect(replayCalls).toEqual(['/shorts/shortA12345', '/shorts/shortB12345', '/shorts/shortC12345', '/shorts/shortB12345']);
    } finally {
      dispose();
      document.removeEventListener(YOUTUBE_BRIDGE_REPLAY_EVENT, onReplay);
    }
  });

  it('runtimeTranslationPipeline resolves caption container inside active locator player first', () => {
    const {document, window} = parseHTML(
      '<!doctype html><body>'
      + '<div id="movie_player"><div class="ytp-caption-window-container"><span class="ytp-caption-segment">STALE</span></div></div>'
      + '<div id="shorts-player"><div class="ytp-caption-window-container"><span class="ytp-caption-segment">ACTIVE</span></div></div>'
      + '</body>',
    );
    vi.stubGlobal('document', document);
    Object.defineProperty(window, 'location', {configurable: true, value: new URL('https://www.youtube.com/shorts/abc123')});
    vi.stubGlobal('window', window);
    const seen: string[] = [];
    const shortsPlayer = document.getElementById('shorts-player')!;
    setRect(shortsPlayer, rect(0, 0, 452, 804));
    const pipeline = createRuntimeTranslationPipeline({
      doc: document,
      cfg: Object.assign(new Config(), {on: true, videoTranslationEnabled: true, videoSubtitleVisible: true, videoSubtitleDisplayMode: 'original-only'}),
      dead: () => false,
      isYt: () => true,
      isMedia: () => false,
      canTx: () => false,
      hide: () => false,
      video: () => null,
      player: () => shortsPlayer,
      epoch: () => 0,
      trackVer: () => 0,
      cues: () => [],
      offset: () => 0,
      now: () => 0,
      adj: () => false,
      adjCue: () => null,
      mapCue: c => c,
      readText: c => { const t = c?.textContent?.trim() || ''; seen.push(t); return t; },
      syncX: () => null,
      human: () => '',
      tx: async s => s,
      tr: {peek: () => undefined, hasFailure: () => false, cancelPending: () => {}},
      reading: {enabled: () => false, state: {status: 'idle'}, clear: () => {}, renderCaption: () => {}},
      coarse: () => false,
      clock: () => {},
      unobs: () => {},
      ui: () => {},
    });
    pipeline.update();
    expect(seen).toContain('ACTIVE');
    expect(seen).not.toContain('STALE');
    // When active locator player has no caption container, falls back to document findCaptionContainer().
    const emptyPlayer = document.createElement('div');
    const seenFallback: string[] = [];
    const fallbackPipeline = createRuntimeTranslationPipeline({
      doc: document,
      cfg: Object.assign(new Config(), {on: true, videoTranslationEnabled: true, videoSubtitleVisible: true, videoSubtitleDisplayMode: 'original-only'}),
      dead: () => false,
      isYt: () => true,
      isMedia: () => false,
      canTx: () => false,
      hide: () => false,
      video: () => null,
      player: () => emptyPlayer,
      epoch: () => 0,
      trackVer: () => 0,
      cues: () => [],
      offset: () => 0,
      now: () => 0,
      adj: () => false,
      adjCue: () => null,
      mapCue: c => c,
      readText: c => { const t = c?.textContent?.trim() || ''; seenFallback.push(t); return t; },
      syncX: () => null,
      human: () => '',
      tx: async s => s,
      tr: {peek: () => undefined, hasFailure: () => false, cancelPending: () => {}},
      reading: {enabled: () => false, state: {status: 'idle'}, clear: () => {}, renderCaption: () => {}},
      coarse: () => false,
      clock: () => {},
      unobs: () => {},
      ui: () => {},
    });
    fallbackPipeline.update();
    expect(seenFallback.length).toBeGreaterThan(0);
    fallbackPipeline.destroy();
    pipeline.destroy();
  });
});
