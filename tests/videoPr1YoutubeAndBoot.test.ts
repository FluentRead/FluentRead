/**
 * @file tests/videoPr1YoutubeAndBoot.test.ts
 * 文件职责：验证 PR-1 YouTube 字幕桥/解析/记忆化/pot 复用/youtube-nocookie、Coursera 异步 track 升级、并行启动与轻量 bridgeEvents 解耦的全部行为与边界。
 * 主要内容：覆盖 bridgeEvents 常量一致性、/youtubei/v1/player 最小化捕获与 SPA 回放、srv3 XML/WebVTT 前导字符分流解析、youtubeTrackHelpers 全分支、YoutubeHumanCaptions pot/nocookie/player 联动、Coursera 升级与销毁清理、pageAvailability 并行启动竞态，以及真实 runtime 冷启动回放顺序与 0 重复请求。
 * 模块边界：只 mock 浏览器外部端口（fetch、config store、runtimeMessages、i18n 等），不重写业务核心算法，不与其他 worker 的 Bilibili 测试文件重叠。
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
    Promise.all(items.map(async item => {
      try {
        return {ok: true as const, result: await runtimePorts.annotate(item.text, item.language, signal)};
      } catch (error) {
        return {ok: false as const, error: error instanceof Error ? error.message : String(error)};
      }
    })),
}));
vi.mock('@/src/platform/browser/runtimeMessages', () => ({sendRuntimeMessage: runtimePorts.send}));
vi.mock('webextension-polyfill', () => ({default: {runtime: {getURL: (path: string) => 'chrome-extension://fixture/' + path}}}));
vi.mock('@/src/platform/storage/downloadProgress', () => ({watchContentDownloadProgress: vi.fn(() => () => undefined)}));
vi.mock('@/src/ui/i18n', () => ({
  useUiI18n: () => ({t: (key: string) => key}),
  createUiI18nPlugin: () => ({install() {}}),
}));
vi.mock('@/src/features/reading-assistant/ui/answer/public', () => ({ReadingAnswer: {render: () => null}}));
vi.mock('@/src/features/reading-assistant/public', () => ({streamReading: vi.fn()}));

import {Config} from '@/src/core/config/model';
import {
  BILIBILI_BRIDGE_DISPOSE_EVENT as SHARED_BILI_DISPOSE,
  BILIBILI_BRIDGE_ENABLE_EVENT as SHARED_BILI_ENABLE,
} from '@/src/features/video-subtitle/bridgeEvents';
import {
  BILIBILI_BRIDGE_DISPOSE_EVENT,
  BILIBILI_BRIDGE_ENABLE_EVENT,
} from '@/src/features/video-subtitle/content/bilibiliCaptionBridge';
import {
  YOUTUBE_BRIDGE_DISPOSE_EVENT,
  YOUTUBE_BRIDGE_REPLAY_EVENT,
  YOUTUBE_PLAYER_TRACKS_MESSAGE,
  YOUTUBE_TIMED_TEXT_MESSAGE,
  createYoutubePlayerTracksPayload,
  installYoutubeTimedTextBridgeCore,
  isYoutubePlayerUrl,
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
import {parseYoutubeTimedTextResponse} from '@/src/features/video-subtitle/content/youtubeSubtitleData';
import {
  createYoutubeTrackStore,
  isYoutubeTimedTextHost,
  normalizeYoutubeTimedTextRequestUrl,
  resolveYoutubeTimedTextUrl,
  validateYoutubePlayerTracksMessage,
} from '@/src/features/video-subtitle/content/youtubeTrackHelpers';
import {YoutubeHumanCaptions} from '@/src/features/video-subtitle/content/youtubeHumanCaptions';
import {hasCourseraCourseTrack, mountCourseraWithTrackUpgrade} from '@/src/features/video-subtitle/content/courseraTrackUpgrade';
import {createContentPageAvailabilityRuntime} from '@/src/app/content/pageAvailability';
import {mountVideoSubtitleTranslation} from '@/src/features/video-subtitle/content/runtime';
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

class FakeXhr implements YoutubeXhrPort {
  responseText: unknown = '';
  readonly listeners = new Map<string, Array<() => void>>();
  addEventListener(type: string, listener: () => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }
  emit(type: string) {
    for (const listener of this.listeners.get(type) ?? []) listener();
  }
}

function makeSlot<T extends (...args: never[]) => unknown>(initial: T): YoutubeBridgeMethodSlot<T> {
  let value = initial;
  return {get: () => value, set: (next) => { value = next; }};
}

function bridgeFixture(resourcePolicy?: YoutubeTimedTextBridgeEnvironment['resourcePolicy']) {
  let href = 'https://www.youtube.com/watch?v=videoA12345';
  const posts: YoutubeBridgePayload[] = [];
  const pageEvents = new FakeTarget();
  const documentEvents = new FakeTarget();
  const originalFetch = vi.fn(async () => ({clone: () => ({text: async () => ''})})) as unknown as YoutubeFetchPort;
  const originalOpen = vi.fn(function (this: YoutubeXhrPort) { return this; }) as unknown as YoutubeXhrOpenPort;
  const originalSend = vi.fn(function (this: YoutubeXhrPort) { return this; }) as unknown as YoutubeXhrSendPort;
  const fetchSlot = makeSlot(originalFetch);
  const openSlot = makeSlot(originalOpen);
  const sendSlot = makeSlot(originalSend);
  const env: YoutubeTimedTextBridgeEnvironment = {
    stateHost: {},
    resourcePolicy,
    fetch: fetchSlot,
    xhrOpen: openSlot,
    xhrSend: sendSlot,
    pageEvents,
    documentEvents,
    getHref: () => href,
    getOrigin: () => new URL(href).origin,
    postMessage: payload => posts.push(payload),
  };
  return {
    env,
    posts,
    pageEvents,
    documentEvents,
    originalFetch: originalFetch as unknown as ReturnType<typeof vi.fn>,
    fetchSlot,
    openSlot,
    sendSlot,
    setHref: (next: string) => { href = next; },
  };
}

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  runtimePorts.subscribers.clear();
});

describe('bridgeEvents zero-dep constants', () => {
  it('matches bilibiliCaptionBridge exported event names exactly', () => {
    expect(SHARED_BILI_DISPOSE).toBe(BILIBILI_BRIDGE_DISPOSE_EVENT);
    expect(SHARED_BILI_ENABLE).toBe(BILIBILI_BRIDGE_ENABLE_EVENT);
  });
});

describe('pageAvailability parallel boot & version race guard', () => {
  it('starts syncVideoSubtitlePage in parallel and skips when activatePageFeatures synchronously disables', async () => {
    let enabled = true;
    let active = false;
    let resolveActivation!: () => void;
    const mountVideo = vi.fn(() => vi.fn());
    const runtime = createContentPageAvailabilityRuntime({
      isEnabled: () => enabled,
      isPageFeaturesActive: () => active,
      isVideoPage: () => true,
      shouldAutomaticallyTranslate: () => false,
      isFullPageTranslationActive: () => false,
      setMainWorldBridgesEnabled: vi.fn(),
      activatePageFeatures: () => new Promise<void>(resolve => {
        active = true;
        resolveActivation = resolve;
      }),
      disposePageFeatures: vi.fn(() => { active = false; }),
      mountVideoSubtitle: mountVideo,
      autoTranslate: vi.fn(),
    });
    const pending = runtime.reconcile();
    await flushMicrotasks(2);
    expect(mountVideo).toHaveBeenCalledOnce();
    resolveActivation();
    await pending;

    const syncDisableMount = vi.fn(() => vi.fn());
    const syncDisableRuntime = createContentPageAvailabilityRuntime({
      isEnabled: () => enabled,
      isPageFeaturesActive: () => false,
      isVideoPage: () => true,
      shouldAutomaticallyTranslate: () => false,
      isFullPageTranslationActive: () => false,
      setMainWorldBridgesEnabled: vi.fn(),
      activatePageFeatures: async () => { enabled = false; },
      disposePageFeatures: vi.fn(),
      mountVideoSubtitle: syncDisableMount,
      autoTranslate: vi.fn(),
    });
    await syncDisableRuntime.reconcile();
    expect(syncDisableMount).not.toHaveBeenCalled();
  });
});

describe('YouTube /youtubei/v1/player minimal bridge capture & replay', () => {
  it('matches YouTube and nocookie player URLs and strips full player JSON', () => {
    const base = 'https://www.youtube.com/watch?v=vidA1234567';
    expect(isYoutubePlayerUrl('/youtubei/v1/player?key=abc', base)).toBe(true);
    expect(isYoutubePlayerUrl('https://www.youtube-nocookie.com/youtubei/v1/player', base)).toBe(true);
    expect(isYoutubePlayerUrl('https://evil.example/youtubei/v1/player', base)).toBe(false);
    expect(isYoutubePlayerUrl('/youtubei/v1/next', base)).toBe(false);
    expect(isYoutubePlayerUrl('http://[bad', base)).toBe(false);

    expect(createYoutubePlayerTracksPayload('/watch', '{"playerCaptionsTracklistRenderer":1}', base)).toBeNull();
    expect(createYoutubePlayerTracksPayload('/youtubei/v1/player', '', base)).toBeNull();
    expect(createYoutubePlayerTracksPayload('/youtubei/v1/player', '{}', base)).toBeNull();
    expect(createYoutubePlayerTracksPayload('/youtubei/v1/player', '{playerCaptionsTracklistRenderer', base)).toBeNull();
    expect(createYoutubePlayerTracksPayload('/youtubei/v1/player', JSON.stringify({
      videoDetails: {videoId: ''},
      captions: {playerCaptionsTracklistRenderer: {captionTracks: []}},
    }), base)).toBeNull();
    expect(createYoutubePlayerTracksPayload('/youtubei/v1/player', JSON.stringify({
      videoDetails: {videoId: 'vidA1234567'},
      captions: {playerCaptionsTracklistRenderer: {captionTracks: []}},
    }), base)).toBeNull();
    expect(createYoutubePlayerTracksPayload('/youtubei/v1/player', JSON.stringify({
      captions: {playerCaptionsTracklistRenderer: {captionTracks: []}},
    }), base)).toBeNull();
    expect(createYoutubePlayerTracksPayload('/youtubei/v1/player', JSON.stringify({
      videoDetails: {videoId: 'vidA1234567'},
      captions: {playerCaptionsTracklistRenderer: {captionTracks: [null, {baseUrl: 123, languageCode: 456}, {baseUrl: 'https://evil.test/api/timedtext?lang=en', languageCode: 'en'}]}},
    }), base)).toBeNull();

    const manyTracks = Array.from({length: 70}, (_, index) => ({
      baseUrl: `https://www.youtube.com/api/timedtext?v=vidA1234567&lang=l${index}`,
      languageCode: `l${index}`,
    }));
    const payload = createYoutubePlayerTracksPayload('/youtubei/v1/player', JSON.stringify({
      videoDetails: {videoId: 'vidA1234567'},
      playabilityStatus: {secret: 'drop-me'},
      streamingData: {formats: ['drop-me']},
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [
            null,
            {baseUrl: '', languageCode: 'en'},
            {baseUrl: 'http://www.youtube.com/api/timedtext?v=vidA1234567&lang=en', languageCode: 'en'},
            {baseUrl: 'https://www.youtube.com/api/timedtext?v=other&lang=en', languageCode: 'en'},
            {baseUrl: 'https://www.youtube.com/api/timedtext?v=vidA1234567&lang=en', languageCode: 'en', kind: 'asr', name: {simpleText: 'English'}},
            {baseUrl: 'https://www.youtube-nocookie.com/api/timedtext?lang=ja', languageCode: 'ja', kind: 123, name: {simpleText: 456}},
            ...manyTracks,
          ],
        },
      },
    }), base);
    expect(payload).not.toBeNull();
    expect(Object.keys(payload!)).toEqual(['source', 'type', 'videoId', 'captionTracks']);
    expect(payload!.captionTracks).toHaveLength(64);
    expect(payload!.captionTracks[0]).toEqual({
      baseUrl: 'https://www.youtube.com/api/timedtext?v=vidA1234567&lang=en',
      languageCode: 'en',
      kind: 'asr',
      name: 'English',
    });
    expect(payload!.captionTracks[1]).toEqual({
      baseUrl: 'https://www.youtube-nocookie.com/api/timedtext?lang=ja',
      languageCode: 'ja',
    });
    expect(createYoutubePlayerTracksPayload('/youtubei/v1/player', JSON.stringify({
      videoDetails: {videoId: 'vidA1234567'},
      captions: {playerCaptionsTracklistRenderer: {}},
    }), base)).toBeNull();
  });

  it('captures fetch/XHR player tracks across SPA navigation, replays bounded cache, and ignores custom X policy', async () => {
    const f = bridgeFixture({
      matches: isYoutubeTimedTextUrl,
      payload: () => null,
      replayLatest: true,
    });
    const dispose = installYoutubeTimedTextBridgeCore(f.env);
    try {
      let resolveText!: (value: string) => void;
      f.originalFetch.mockResolvedValueOnce({
        clone: () => ({text: () => new Promise<string>(resolve => { resolveText = resolve; })}),
      });
      await f.fetchSlot.get().call({}, '/youtubei/v1/player?prettyPrint=false');
      // SPA 导航：请求发起时为 videoA，响应完成时已切换到 videoB。
      f.setHref('https://www.youtube.com/watch?v=videoB12345');
      resolveText(JSON.stringify({
        videoDetails: {videoId: 'videoB12345'},
        captions: {playerCaptionsTracklistRenderer: {captionTracks: [{baseUrl: 'https://www.youtube.com/api/timedtext?v=videoB12345&lang=en', languageCode: 'en'}]}},
      }));
      await flushMicrotasks();
      expect(f.posts).toHaveLength(1);
      expect(f.posts[0]).toMatchObject({type: YOUTUBE_PLAYER_TRACKS_MESSAGE, videoId: 'videoB12345'});

      // XHR 路径 + 超过 16 个视频淘汰旧条目
      for (let i = 0; i < 17; i += 1) {
        const xhr = new FakeXhr();
        xhr.responseText = JSON.stringify({
          videoDetails: {videoId: `vid${String(i).padStart(8, '0')}`},
          captions: {playerCaptionsTracklistRenderer: {captionTracks: [{baseUrl: `https://www.youtube.com/api/timedtext?v=vid${String(i).padStart(8, '0')}&lang=en`, languageCode: 'en'}]}},
        });
        f.openSlot.get().call(xhr, 'POST', '/youtubei/v1/player');
        f.sendSlot.get().call(xhr);
        xhr.emit('load');
      }
      f.posts.length = 0;
      // 跨 origin 抛弃 player 响应；空/无关 player 响应不发布。
      f.originalFetch.mockResolvedValueOnce({clone: () => ({text: async () => '{}'})});
      await f.fetchSlot.get().call({}, '/youtubei/v1/player');
      await flushMicrotasks();
      expect(f.posts).toHaveLength(0);
      let resolveCross!: (value: string) => void;
      f.originalFetch.mockResolvedValueOnce({
        clone: () => ({text: () => new Promise<string>(resolve => { resolveCross = resolve; })}),
      });
      await f.fetchSlot.get().call({}, '/youtubei/v1/player');
      f.setHref('https://www.youtube-nocookie.com/embed/videoB12345');
      resolveCross(JSON.stringify({
        videoDetails: {videoId: 'videoB12345'},
        captions: {playerCaptionsTracklistRenderer: {captionTracks: [{baseUrl: 'https://www.youtube.com/api/timedtext?v=videoB12345&lang=en', languageCode: 'en'}]}},
      }));
      await flushMicrotasks();
      expect(f.posts).toHaveLength(0);
      // 畸形当前地址 replay 不抛错；已淘汰 videoB12345 不回放；最新视频可回放。
      f.setHref('not-a-valid-url');
      f.documentEvents.dispatch(YOUTUBE_BRIDGE_REPLAY_EVENT);
      expect(f.posts).toHaveLength(0);
      f.setHref('https://www.youtube.com/watch?v=videoB12345');
      f.documentEvents.dispatch(YOUTUBE_BRIDGE_REPLAY_EVENT);
      expect(f.posts).toHaveLength(0);
      f.setHref('https://www.youtube.com/watch?v=vid00000016');
      f.documentEvents.dispatch(YOUTUBE_BRIDGE_REPLAY_EVENT);
      expect(f.posts).toHaveLength(1);
      // dispose 清空 player 缓存；再派发 replay 无输出。
      f.documentEvents.dispatch(YOUTUBE_BRIDGE_DISPOSE_EVENT);
      f.posts.length = 0;
      f.documentEvents.dispatch(YOUTUBE_BRIDGE_REPLAY_EVENT);
      expect(f.posts).toHaveLength(0);
    } finally {
      dispose();
    }

    // 非 YouTube 自定义 policy 不拦截 /youtubei/v1/player，且 malformed origin 安全返回 false。
    const custom = bridgeFixture({matches: url => url.includes('custom-only'), payload: () => null});
    const disposeCustom = installYoutubeTimedTextBridgeCore(custom.env);
    try {
      custom.originalFetch.mockResolvedValueOnce({clone: () => ({text: async () => '{"playerCaptionsTracklistRenderer":{}}'})});
      await custom.fetchSlot.get().call({}, '/youtubei/v1/player');
      await flushMicrotasks();
      expect(custom.posts).toHaveLength(0);
      custom.setHref('bad-href');
      await custom.fetchSlot.get().call({}, '/youtubei/v1/player');
      await flushMicrotasks();
      expect(custom.posts).toHaveLength(0);
    } finally {
      disposeCustom();
    }

    // 覆盖 isSameOriginUrl 的 catch 分支（请求发起时合法，响应完成前 currentHref 非法）。
    const invalidHref = bridgeFixture();
    const disposeInvalid = installYoutubeTimedTextBridgeCore(invalidHref.env);
    try {
      let resolveInvalid!: (value: string) => void;
      invalidHref.originalFetch.mockResolvedValueOnce({
        clone: () => ({text: () => new Promise<string>(resolve => { resolveInvalid = resolve; })}),
      });
      await invalidHref.fetchSlot.get().call({}, '/youtubei/v1/player');
      invalidHref.setHref('not-a-url');
      resolveInvalid(JSON.stringify({
        videoDetails: {videoId: 'videoB12345'},
        captions: {playerCaptionsTracklistRenderer: {captionTracks: [{baseUrl: 'https://www.youtube.com/api/timedtext?v=videoB12345&lang=en', languageCode: 'en'}]}},
      }));
      await flushMicrotasks();
      expect(invalidHref.posts).toHaveLength(0);
      invalidHref.setHref('https://www.youtube.com/watch?v=videoC12345');
      invalidHref.originalFetch.mockResolvedValueOnce({
        clone: () => ({text: async () => JSON.stringify({
          videoDetails: {videoId: 'videoC12345'},
          captions: {playerCaptionsTracklistRenderer: {captionTracks: [{baseUrl: 'https://www.youtube.com/api/timedtext?v=videoC12345&lang=en', languageCode: 'en'}]}},
        })}),
      });
      await invalidHref.fetchSlot.get().call({}, '/youtubei/v1/player');
      await flushMicrotasks();
      expect(invalidHref.posts).toHaveLength(1);
    } finally {
      disposeInvalid();
    }
  });
});

describe('youtubeSubtitleData format dispatch, srv3 XML & WebVTT', () => {
  it('dispatches JSON3, XML, and WebVTT by leading characters without calling JSON.parse on XML/VTT', () => {
    const parseSpy = vi.spyOn(JSON, 'parse');
    expect(parseYoutubeTimedTextResponse('{invalid-json')).toEqual([]);
    expect(parseSpy).toHaveBeenCalledTimes(1);

    parseSpy.mockClear();
    const srv3 = '<timedtext format="3"><body><p t="1000" d="1500"><s>Hello </s><s>srv3</s></p><p t="3000">No dur</p><p d="100">Missing t</p><p t="-1" d="100">Neg</p><p t="1e308" d="1e308">Overflow</p><p t="4000" d="500"></p></body></timedtext>';
    const prevParser = Object.getOwnPropertyDescriptor(globalThis, 'DOMParser');
    try {
      Reflect.deleteProperty(globalThis, 'DOMParser');
      expect(parseYoutubeTimedTextResponse(srv3)).toEqual([
        {startMs: 1000, durationMs: 1500, text: 'Hello srv3'},
        {startMs: 3000, durationMs: 0, text: 'No dur'},
      ]);
      Object.defineProperty(globalThis, 'DOMParser', {
        configurable: true,
        value: class {
          parseFromString() {
            const pNodes = [
              {getAttribute: (name: string) => name === 't' ? '1000' : '1500', textContent: 'DOM srv3'},
              {getAttribute: (name: string) => name === 't' ? '2000' : null, textContent: 'No dur'},
              {getAttribute: (name: string) => name === 't' ? null : '500', textContent: 'Skip'},
              {getAttribute: (name: string) => name === 't' ? '3000' : '500', textContent: ''},
            ];
            return {querySelectorAll: (selector: string) => selector === 'p' ? pNodes : []};
          }
        },
      });
      expect(parseYoutubeTimedTextResponse(srv3)).toEqual([
        {startMs: 1000, durationMs: 1500, text: 'DOM srv3'},
        {startMs: 2000, durationMs: 0, text: 'No dur'},
      ]);
    } finally {
      if (prevParser) Object.defineProperty(globalThis, 'DOMParser', prevParser);
      else Reflect.deleteProperty(globalThis, 'DOMParser');
    }

    const vtt = '\uFEFFWEBVTT\r\n\r\nNOTE comment\r\n\r\nSTYLE\r\n::cue { color: white }\r\n\r\n1\r\n00:01.250 --> 00:03.500 align:start\r\n<c>First</c> &amp; cue\r\n\r\n01:02:03.000 --> 01:02:05.000\r\nHour cue\r\n\r\n00:61:00.000 --> 00:62:00.000\r\nBad min\r\n\r\n00:05.000 --> 00:05.000\r\nZero dur\r\n\r\nnot timing\r\n\r\n00:06.000 --> bad\r\nBad end\r\n\r\n00:07.000 --> 00:08.000\r\n<b></b>';
    expect(parseYoutubeTimedTextResponse(vtt)).toEqual([
      {startMs: 1250, durationMs: 2250, text: 'First & cue'},
      {startMs: 3_723_000, durationMs: 2000, text: 'Hour cue'},
    ]);
    expect(parseYoutubeTimedTextResponse('plain text')).toEqual([]);
    expect(parseYoutubeTimedTextResponse('WEBVTT\n\n\n00:00.000 --> \nEmpty end')).toEqual([]);
    expect(parseYoutubeTimedTextResponse('WEBVTT\n\n-->\nMissing times')).toEqual([]);
    expect(parseSpy).not.toHaveBeenCalled();
  });
});

describe('youtubeTrackHelpers & YoutubeHumanCaptions integration', () => {
  it('normalizes hosts, appends pot, validates player messages, and memoizes/bounds store', () => {
    expect(isYoutubeTimedTextHost('www.youtube.com')).toBe(true);
    expect(isYoutubeTimedTextHost('www.youtube-nocookie.com')).toBe(true);
    expect(isYoutubeTimedTextHost('evil.test')).toBe(false);

    expect(normalizeYoutubeTimedTextRequestUrl('bad', 'www.youtube.com')).toBeNull();
    expect(normalizeYoutubeTimedTextRequestUrl('http://www.youtube.com/api/timedtext?v=1', 'www.youtube.com')).toBeNull();
    expect(normalizeYoutubeTimedTextRequestUrl('https://evil.test/api/timedtext?v=1', 'www.youtube.com')).toBeNull();
    expect(normalizeYoutubeTimedTextRequestUrl('https://www.youtube.com/watch?v=1', 'www.youtube.com')).toBeNull();
    expect(normalizeYoutubeTimedTextRequestUrl('https://www.youtube.com/api/timedtext?v=1', 'www.youtube-nocookie.com', 'POT123'))
      .toBe('https://www.youtube-nocookie.com/api/timedtext?v=1&pot=POT123');
    expect(normalizeYoutubeTimedTextRequestUrl('https://www.youtube-nocookie.com/api/timedtext?v=1&pot=KEEP', 'www.youtube.com', 'NEW'))
      .toBe('https://www.youtube.com/api/timedtext?v=1&pot=KEEP');
    expect(normalizeYoutubeTimedTextRequestUrl('https://www.youtube.com/api/timedtext?v=1', 'other.test', 'P1'))
      .toBe('https://www.youtube.com/api/timedtext?v=1&pot=P1');

    const href = 'https://www.youtube.com/watch?v=vidA';
    expect(validateYoutubePlayerTracksMessage(null, href)).toBeNull();
    expect(validateYoutubePlayerTracksMessage([], href)).toBeNull();
    expect(validateYoutubePlayerTracksMessage({source: 'x', type: YOUTUBE_PLAYER_TRACKS_MESSAGE}, href)).toBeNull();
    expect(validateYoutubePlayerTracksMessage({source: 'fluent-read', type: YOUTUBE_PLAYER_TRACKS_MESSAGE}, 'ftp://www.youtube.com/watch?v=vidA')).toBeNull();
    expect(validateYoutubePlayerTracksMessage({source: 'fluent-read', type: YOUTUBE_PLAYER_TRACKS_MESSAGE}, 'not-a-url')).toBeNull();
    expect(validateYoutubePlayerTracksMessage({source: 'fluent-read', type: YOUTUBE_PLAYER_TRACKS_MESSAGE, videoId: 123, captionTracks: []}, href)).toBeNull();
    expect(validateYoutubePlayerTracksMessage({source: 'fluent-read', type: YOUTUBE_PLAYER_TRACKS_MESSAGE, videoId: '', captionTracks: []}, href)).toBeNull();
    expect(validateYoutubePlayerTracksMessage({source: 'fluent-read', type: YOUTUBE_PLAYER_TRACKS_MESSAGE, videoId: 'vidA', captionTracks: []}, href)).toBeNull();
    expect(validateYoutubePlayerTracksMessage({
      source: 'fluent-read', type: YOUTUBE_PLAYER_TRACKS_MESSAGE, videoId: 'vidA',
      captionTracks: [
        null,
        {baseUrl: 123, languageCode: 456},
        {baseUrl: '', languageCode: 'en'},
        {baseUrl: 'https://evil.test/api/timedtext?lang=en', languageCode: 'en'},
        {baseUrl: 'http://www.youtube.com/api/timedtext?v=vidA&lang=en', languageCode: 'en'},
        {baseUrl: 'https://www.youtube.com/api/timedtext?v=other&lang=en', languageCode: 'en'},
      ],
    }, href)).toBeNull();
    expect(validateYoutubePlayerTracksMessage({
      source: 'fluent-read', type: YOUTUBE_PLAYER_TRACKS_MESSAGE, videoId: 'vidA',
      captionTracks: [
        {baseUrl: 'https://www.youtube.com/api/timedtext?v=vidA&lang=en', languageCode: 'en', kind: 'asr', name: 'English'},
        {baseUrl: 'https://www.youtube-nocookie.com/api/timedtext?lang=zh', languageCode: 'zh'},
      ],
    }, href)).toEqual({
      videoId: 'vidA',
      tracks: [
        {baseUrl: 'https://www.youtube.com/api/timedtext?v=vidA&lang=en', languageCode: 'en', kind: 'asr', name: 'English'},
        {baseUrl: 'https://www.youtube-nocookie.com/api/timedtext?lang=zh', languageCode: 'zh', kind: undefined, name: undefined},
      ],
    });

    const store = createYoutubeTrackStore();
    store.rememberPlayerTracks('', [{baseUrl: 'https://www.youtube.com/api/timedtext?v=a&lang=en', languageCode: 'en'}]);
    store.rememberPlayerTracks('a', []);
    expect(store.getCapturedTracks('')).toBeUndefined();
    expect(store.getPot('')).toBe('');
    expect(store.rememberTimedTextPot('not-a-url')).toBe(false);
    expect(store.rememberTimedTextPot('https://www.youtube.com/api/timedtext?pot=tok0')).toBe(false);
    expect(store.rememberTimedTextPot('https://www.youtube.com/api/timedtext?v=a')).toBe(false);
    expect(store.rememberTimedTextPot('https://www.youtube.com/api/timedtext?v=a&pot=tok1')).toBe(true);
    expect(store.rememberTimedTextPot('https://www.youtube.com/api/timedtext?v=a&pot=tok1')).toBe(false);
    expect(store.getPot('a')).toBe('tok1');
    for (let i = 0; i < 18; i += 1) {
      store.rememberPlayerTracks(`v${i}`, [{baseUrl: `https://www.youtube.com/api/timedtext?v=v${i}&lang=en`, languageCode: 'en'}]);
      store.rememberTimedTextPot(`https://www.youtube.com/api/timedtext?v=v${i}&pot=p${i}`);
    }
    expect(store.getCapturedTracks('v0')).toBeUndefined();
    expect(store.getCapturedTracks('v17')).toHaveLength(1);
    expect(store.getPot('v0')).toBe('');
    expect(store.getPot('v17')).toBe('p17');

    // 脚本解析结果记忆化：重复调用仅执行一次 JSON.parse。
    const scripts = [{textContent: `var ytInitialPlayerResponse=${JSON.stringify({
      videoDetails: {videoId: 'memo1'},
      captions: {playerCaptionsTracklistRenderer: {captionTracks: [{baseUrl: 'https://www.youtube.com/api/timedtext?v=memo1&lang=en', languageCode: 'en'}]}},
    })};`}];
    const root = {querySelectorAll: () => scripts} as unknown as ParentNode;
    const parseSpy = vi.spyOn(JSON, 'parse');
    expect(store.getTracks(root, 'memo1')).toHaveLength(1);
    expect(store.getTracks(root, 'memo1')).toHaveLength(1);
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(store.getTracks(root, '')).toHaveLength(1);

    expect(resolveYoutubeTimedTextUrl(root, new URL('https://www.youtube.com/'), 'en', store)).toBeNull();
    expect(resolveYoutubeTimedTextUrl({querySelectorAll: () => []} as unknown as ParentNode, new URL('https://www.youtube.com/watch?v=empty'), 'en', store)).toBeNull();
    store.rememberPlayerTracks('badurl', [{baseUrl: 'not-a-url', languageCode: 'en'}]);
    expect(resolveYoutubeTimedTextUrl(root, new URL('https://www.youtube.com/watch?v=badurl'), 'en', store)).toBeNull();
    store.rememberPlayerTracks('abcdefghijk', [{baseUrl: 'https://www.youtube.com/api/timedtext?v=abcdefghijk&lang=en', languageCode: 'en'}]);
    store.rememberTimedTextPot('https://www.youtube.com/api/timedtext?v=abcdefghijk&pot=POTX');
    expect(resolveYoutubeTimedTextUrl(root, new URL('https://www.youtube-nocookie.com/embed/abcdefghijk'), 'en', store))
      .toBe('https://www.youtube-nocookie.com/api/timedtext?v=abcdefghijk&lang=en&fmt=json3&xorb=2&xobt=3&xovt=3&c=WEB&cplayer=UNIPLAYER&pot=POTX');
    store.clear();
    expect(store.getCapturedTracks('abcdefghijk')).toBeUndefined();
  });

  it('wakes YoutubeHumanCaptions when player tracks or pot arrive and aligns youtube-nocookie origin', async () => {
    vi.useFakeTimers();
    const store = createYoutubeTrackStore();
    const emptyRoot = {querySelectorAll: () => []} as unknown as ParentNode;
    const nocookieLoc = new URL('https://www.youtube-nocookie.com/embed/abcdefghijk');
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('{}'))
      .mockResolvedValueOnce(new Response(JSON.stringify({events: [{tStartMs: 0, dDurationMs: 1000, segs: [{utf8: '人工字幕'}]}]})));
    const source = new YoutubeHumanCaptions(fetchMock, vi.fn(), {random: () => 0, trackStore: store});

    source.sync(emptyRoot, nocookieLoc, 'zh-Hans', true);
    source.sync(emptyRoot, nocookieLoc, 'zh-Hans', true);
    expect(fetchMock).not.toHaveBeenCalled();

    store.rememberPlayerTracks('abcdefghijk', [{baseUrl: 'https://www.youtube.com/api/timedtext?v=abcdefghijk&lang=zh-CN', languageCode: 'zh-CN'}]);
    source.sync(emptyRoot, nocookieLoc, 'zh-Hans', true);
    await source.ready();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toContain('https://www.youtube-nocookie.com/api/timedtext');
    expect(source.ownsUrl('https://www.youtube.com/api/timedtext?v=abcdefghijk&lang=zh-CN')).toBe(true);
    expect(source.ownsUrl('http://www.youtube.com/api/timedtext?v=abcdefghijk&lang=zh-CN')).toBe(false);

    // 退避中 pot 到达后立即重置退避并使用 pot 重试。
    store.rememberTimedTextPot('https://www.youtube.com/api/timedtext?v=abcdefghijk&pot=NEWPOT');
    source.sync(emptyRoot, nocookieLoc, 'zh-Hans', true);
    await source.ready();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toContain('pot=NEWPOT');
    expect(source.at(200)).toBe('人工字幕');

    // 无匹配人工轨的 playerTracks 同样命中 emptyTrackCache。
    source.clear();
    store.rememberPlayerTracks('abcdefghijk', [{baseUrl: 'https://www.youtube.com/api/timedtext?v=abcdefghijk&lang=en&kind=asr', languageCode: 'en', kind: 'asr'}]);
    source.sync(emptyRoot, nocookieLoc, 'zh-Hans', true);
    source.sync(emptyRoot, nocookieLoc, 'zh-Hans', true);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // 带 trackStore 但无 playerTracks 时走记忆化脚本提取。
    source.clear();
    const parseSpy = vi.spyOn(JSON, 'parse');
    const scriptRoot = {querySelectorAll: () => [{textContent: `var ytInitialPlayerResponse=${JSON.stringify({
      videoDetails: {videoId: 'scriptvid12'},
      captions: {playerCaptionsTracklistRenderer: {captionTracks: [{baseUrl: 'https://www.youtube.com/api/timedtext?v=scriptvid12&lang=en', languageCode: 'en', kind: 'asr'}]}},
    })};`}]} as unknown as ParentNode;
    const scriptLoc = new URL('https://www.youtube.com/watch?v=scriptvid12');
    source.sync(scriptRoot, scriptLoc, 'zh-Hans', true);
    source.sync(scriptRoot, scriptLoc, 'zh-Hans', true);
    expect(parseSpy).toHaveBeenCalledTimes(1);
  });
});

describe('courseraTrackUpgrade', () => {
  it('detects invalid URLs and upgrades fallback runtime when Video.js appends track[src] or fires loadedmetadata', async () => {
    const {document, window} = parseHTML('<!doctype html><html><body><video id="v"></video></body></html>');
    vi.stubGlobal('MutationObserver', window.MutationObserver);
    vi.stubGlobal('Node', window.Node);
    const href = 'https://www.coursera.org/learn/python/lecture/Ab12/intro';
    expect(hasCourseraCourseTrack(document, 'not-a-url')).toBe(false);
    expect(hasCourseraCourseTrack(document, href)).toBe(false);

    const disposeFallback = vi.fn();
    const disposePlatform = vi.fn();
    const mountFallback = vi.fn(() => disposeFallback);
    const mountPlatform = vi.fn(() => disposePlatform);
    const dispose = mountCourseraWithTrackUpgrade(document, () => href, mountFallback, mountPlatform);
    expect(mountFallback).toHaveBeenCalledOnce();
    expect(mountPlatform).not.toHaveBeenCalled();

    // 无关节点变更与非 VIDEO loadedmetadata 不触发升级。
    const div = document.createElement('div');
    document.body.appendChild(div);
    div.dispatchEvent(new window.Event('loadedmetadata', {bubbles: true}));
    await flushMicrotasks();
    expect(mountPlatform).not.toHaveBeenCalled();

    // 先插入无 src 的 track 并刷新观察器；随后补写 src 触发 attributes 升级分支。
    const video = document.getElementById('v')!;
    const track = document.createElement('track');
    track.setAttribute('kind', 'subtitles');
    track.setAttribute('srclang', 'en');
    video.appendChild(track);
    await flushMicrotasks();
    expect(mountPlatform).not.toHaveBeenCalled();
    track.setAttribute('src', 'https://www.coursera.org/api/subtitleAssetProxy.v1/en.vtt');
    await flushMicrotasks();
    expect(disposeFallback).toHaveBeenCalledOnce();
    expect(mountPlatform).toHaveBeenCalledOnce();
    dispose();
    expect(disposePlatform).toHaveBeenCalledOnce();

    // 覆盖非 TRACK 的 src 属性变化与 VIDEO loadedmetadata 触发；dispose 在 queued microtask 前取消升级。
    const {document: bareDoc, window: bareWin} = parseHTML('<!doctype html><html><body><video id="v2"></video><img id="img" /></body></html>');
    vi.stubGlobal('MutationObserver', bareWin.MutationObserver);
    const mountPlatform2 = vi.fn(() => vi.fn());
    const dispose2 = mountCourseraWithTrackUpgrade(bareDoc, () => href, () => vi.fn(), mountPlatform2);
    bareDoc.getElementById('img')!.setAttribute('src', 'https://example.com/a.png');
    await flushMicrotasks();
    expect(mountPlatform2).not.toHaveBeenCalled();
    const t2 = bareDoc.createElement('track');
    t2.setAttribute('kind', 'subtitles');
    t2.setAttribute('srclang', 'en');
    t2.setAttribute('src', 'https://www.coursera.org/api/subtitleAssetProxy.v1/en.vtt');
    bareDoc.getElementById('v2')!.appendChild(t2);
    bareDoc.getElementById('v2')!.dispatchEvent(new bareWin.Event('loadedmetadata', {bubbles: true}));
    bareDoc.getElementById('v2')!.dispatchEvent(new bareWin.Event('loadedmetadata', {bubbles: true}));
    dispose2();
    dispose2();
    await flushMicrotasks();
    expect(mountPlatform2).not.toHaveBeenCalled();

    const docNoRoot = {documentElement: null, addEventListener: vi.fn(), removeEventListener: vi.fn()} as unknown as Document;
    const disposeFallback3 = vi.fn();
    const dispose3 = mountCourseraWithTrackUpgrade(docNoRoot, () => href, () => disposeFallback3, vi.fn(() => vi.fn()));
    dispose3();
    expect(disposeFallback3).toHaveBeenCalledOnce();
  });
});

describe('runtime.ts cold-load replay ordering, player tracks & pot reuse', () => {
  it('replays captured timedtext before syncPlayerUi with 0 duplicate fetch and reuses player tracks + pot', async () => {
    vi.useFakeTimers();
    Object.assign(runtimePorts.config, new Config(), {
      on: true, to: 'zh-Hans', from: 'en', videoTranslationEnabled: true, videoSubtitleVisible: true,
      videoSubtitleDisplayMode: 'bilingual', videoPreferHumanSubtitles: true,
    });
    runtimePorts.translate.mockReset().mockImplementation(async (s: string) => `译:${s}`);
    runtimePorts.send.mockReset().mockResolvedValue({success: true, hit: false});
    runtimePorts.fetch.mockReset().mockImplementation(async () => new Response('{}'));

    const {document, window} = parseHTML('<!doctype html><html><head></head><body><div id="movie_player" class="html5-video-player"><video class="html5-main-video"></video><div class="ytp-right-controls"><button class="ytp-subtitles-button" aria-pressed="true">CC</button></div><div id="ytp-caption-window-container"><span class="ytp-caption-segment"></span></div></div></body></html>');
    const bounds = {left: 0, top: 0, width: 640, height: 360, right: 640, bottom: 360, x: 0, y: 0, toJSON: () => ({})};
    const video = document.querySelector('video')!;
    Object.defineProperties(video, {
      src: {configurable: true, value: 'https://www.youtube.com/fixture.mp4'},
      currentSrc: {configurable: true, value: 'https://www.youtube.com/fixture.mp4'},
      currentTime: {configurable: true, value: 0},
      duration: {configurable: true, value: 60},
      paused: {configurable: true, value: true},
      ended: {configurable: true, value: false},
      seeking: {configurable: true, value: false},
      playbackRate: {configurable: true, value: 1},
      textTracks: {configurable: true, value: Object.assign(new window.EventTarget(), {length: 0})},
    });
    Object.defineProperty(window.HTMLElement.prototype, 'getBoundingClientRect', {configurable: true, value: () => bounds});
    Object.defineProperty(Object.getPrototypeOf(document.createElement('div').style), 'getPropertyPriority', {configurable: true, value: () => ''});
    Object.defineProperty(window, 'location', {configurable: true, value: new URL('https://www.youtube.com/watch?v=replayvid11')});
    Object.defineProperty(window, 'getComputedStyle', {configurable: true, value: () => ({display: 'block', visibility: 'visible', opacity: '1', position: 'relative'})});
    const script = document.createElement('script');
    script.textContent = `var ytInitialPlayerResponse=${JSON.stringify({
      videoDetails: {videoId: 'replayvid11'},
      captions: {playerCaptionsTracklistRenderer: {captionTracks: [
        {baseUrl: 'https://www.youtube.com/api/timedtext?v=replayvid11&lang=en', languageCode: 'en', kind: 'asr'},
      ]}},
    })};`;
    document.body.appendChild(script);

    vi.stubGlobal('document', document);
    vi.stubGlobal('window', window);
    for (const name of ['Node', 'Element', 'HTMLElement', 'HTMLButtonElement', 'HTMLVideoElement', 'HTMLStyleElement', 'MutationObserver', 'CustomEvent']) {
      vi.stubGlobal(name, window[name as keyof typeof window]);
    }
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
    vi.stubGlobal('MutationObserver', SubscribedObserver);
    vi.stubGlobal('getComputedStyle', window.getComputedStyle);
    vi.stubGlobal('fetch', runtimePorts.fetch);
    vi.stubGlobal('ResizeObserver', class {observe() {} disconnect() {}});
    const raf = (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 16);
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
    const onReplay = () => emitMsg({
      source: 'fluent-read',
      type: YOUTUBE_TIMED_TEXT_MESSAGE,
      url: 'https://www.youtube.com/api/timedtext?v=replayvid11&lang=en&kind=asr&fmt=json3',
      responseText: JSON.stringify({events: [{tStartMs: 0, dDurationMs: 2000, segs: [{utf8: 'Early cue'}]}]}),
    });
    document.addEventListener(YOUTUBE_BRIDGE_REPLAY_EVENT, onReplay);
    const dispose = mountVideoSubtitleTranslation();
    try {
      await flushMicrotasks();
      expect(runtimePorts.fetch).not.toHaveBeenCalled();

      // 非当前视频 player 消息只写入缓存，不误拉当前视频。
      emitMsg({
        source: 'fluent-read',
        type: YOUTUBE_PLAYER_TRACKS_MESSAGE,
        videoId: 'othervid999',
        captionTracks: [
          {baseUrl: 'https://www.youtube.com/api/timedtext?v=othervid999&lang=zh-CN', languageCode: 'zh-CN'},
        ],
      });
      await flushMicrotasks();
      expect(runtimePorts.fetch).not.toHaveBeenCalled();

      // 发送 /youtubei/v1/player（含人工中文字幕轨）后触发人工轨请求。
      emitMsg({
        source: 'fluent-read',
        type: YOUTUBE_PLAYER_TRACKS_MESSAGE,
        videoId: 'replayvid11',
        captionTracks: [
          {baseUrl: 'https://www.youtube.com/api/timedtext?v=replayvid11&lang=zh-CN', languageCode: 'zh-CN'},
        ],
      });
      await vi.advanceTimersByTimeAsync(0);
      await flushMicrotasks(24);
      expect(runtimePorts.fetch).toHaveBeenCalledTimes(1);
      // 模拟人工轨 timedtext 消息携带 pot；退避立即重置并用 pot 重试。
      emitMsg({
        source: 'fluent-read',
        type: YOUTUBE_TIMED_TEXT_MESSAGE,
        url: 'https://www.youtube.com/api/timedtext?v=replayvid11&lang=zh-CN&fmt=json3&pot=HUM_POT',
        responseText: JSON.stringify({events: [{tStartMs: 0, dDurationMs: 2000, segs: [{utf8: '早到字幕'}]}]}),
      });
      await vi.advanceTimersByTimeAsync(0);
      await flushMicrotasks(24);
      expect(runtimePorts.fetch).toHaveBeenCalledTimes(2);
      expect(String(runtimePorts.fetch.mock.calls[1][0])).toContain('pot=HUM_POT');
    } finally {
      document.removeEventListener(YOUTUBE_BRIDGE_REPLAY_EVENT, onReplay);
      dispose();
    }
  });
});
