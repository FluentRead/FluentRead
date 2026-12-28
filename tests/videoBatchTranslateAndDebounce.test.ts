/**
 * @file tests/videoBatchTranslateAndDebounce.test.ts
 * 文件职责：验证视频字幕批译块大小/流式回退包装器与 YouTube 直播递增前缀防抖纯逻辑。
 * 主要内容：覆盖 getVideoSubtitleBatchSize 的 AI/自定义/组合/机翻分支、translateVideoTextBatchWithFallback 在流式 Port 可用与不可用/userscript/单句/非 AI/原生合批下的路由与参数透传，以及 liveCaptionDebounce 的递增前缀有界防抖（<= 650ms）、句末标点与非前缀立即冲洗和直播播放器判定。
 * 模块边界：仅 mock config store 与 translation client 边界，不触碰真实网络、DOM 定时器或浏览器扩展运行时。
 */
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {Config} from '@/src/core/config/model';

const mocks = vi.hoisted(() => ({
  config: {} as Record<string, unknown>,
  translateVideoTextBatch: vi.fn(),
  translateTextBatchStreaming: vi.fn(),
}));

vi.mock('@/src/services/config/store', () => ({config: mocks.config}));
vi.mock('@/src/services/translation/client', () => ({
  translateVideoTextBatch: (...args: unknown[]) => mocks.translateVideoTextBatch(...args),
  translateTextBatchStreaming: (...args: unknown[]) => mocks.translateTextBatchStreaming(...args),
}));

import {
  getVideoSubtitleBatchSize,
  translateVideoTextBatchWithFallback,
  VIDEO_LLM_BATCH_SIZE,
  VIDEO_MT_BATCH_SIZE,
} from '@/src/features/video-subtitle/content/videoBatchTranslate';
import {
  endsWithSentencePunctuation,
  isGrowingCaptionPrefix,
  isYoutubeLivePlayer,
  LIVE_CAPTION_MAX_WAIT_MS,
  LIVE_CAPTION_SETTLE_MS,
  resolveCaptionStabilityDelay,
} from '@/src/features/video-subtitle/content/liveCaptionDebounce';

beforeEach(() => {
  Object.assign(mocks.config, new Config(), {
    service: 'openai',
    videoService: '',
    from: 'en',
    to: 'zh-Hans',
    useCache: true,
    nativeBatchTranslationEnabled: false,
    videoGlossaryIds: ['gloss-1'],
    customOpenAIProviders: [],
    compositeTranslationProviders: [],
  });
  mocks.translateVideoTextBatch.mockReset().mockResolvedValue(['译1', '译2']);
  mocks.translateTextBatchStreaming.mockReset().mockResolvedValue(['流1', '流2']);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('videoBatchTranslate', () => {
  it('按 AI、自定义 OpenAI-compatible、组合服务与机翻服务返回确定性批块大小', () => {
    expect(getVideoSubtitleBatchSize('openai')).toBe(VIDEO_LLM_BATCH_SIZE);
    expect(getVideoSubtitleBatchSize('google')).toBe(VIDEO_MT_BATCH_SIZE);
    expect(getVideoSubtitleBatchSize('custom:my-llm', [{
      id: 'custom:my-llm',
      name: 'My LLM',
      endpoint: 'https://llm.example/v1/chat/completions',
      models: ['m1'],
    }], [])).toBe(VIDEO_LLM_BATCH_SIZE);
    expect(getVideoSubtitleBatchSize('composite:mixed', [], [{
      id: 'composite:mixed',
      name: 'Mixed',
      strategy: 'sequential',
      services: ['google', 'deepseek'],
      timeoutMs: 10_000,
    }])).toBe(VIDEO_LLM_BATCH_SIZE);
    expect(getVideoSubtitleBatchSize('composite:mt-only', [], [{
      id: 'composite:mt-only',
      name: 'MT Only',
      strategy: 'sequential',
      services: ['google', 'microsoft'],
      timeoutMs: 10_000,
    }])).toBe(VIDEO_MT_BATCH_SIZE);
    // 默认参数读取共享 config
    mocks.config.videoService = 'google';
    expect(getVideoSubtitleBatchSize()).toBe(VIDEO_MT_BATCH_SIZE);
    mocks.config.videoService = 'openai';
    expect(getVideoSubtitleBatchSize()).toBe(VIDEO_LLM_BATCH_SIZE);
    mocks.config.videoService = '';
    mocks.config.service = 'google';
    expect(getVideoSubtitleBatchSize()).toBe(VIDEO_MT_BATCH_SIZE);
  });

  it('非原生合批 AI 服务传入 onSegment 时走 translateTextBatchStreaming，其余场景回退 translateVideoTextBatch', async () => {
    const onSegment = vi.fn();
    const signal = new AbortController().signal;
    vi.stubGlobal('document', {title: 'Demo Video'});
    mocks.config.videoService = 'openai';
    await expect(
      translateVideoTextBatchWithFallback(
        ['Hello', 'World'],
        signal,
        'en',
        {prefetch: true, subtitleContext: ' prev ', discourseContext: ' disc '},
        onSegment,
      ),
    ).resolves.toEqual(['流1', '流2']);
    expect(mocks.translateTextBatchStreaming).toHaveBeenCalledWith(
      ['Hello', 'World'],
      '视频字幕：Demo Video',
      expect.objectContaining({
        signal,
        serviceOverride: 'openai',
        sourceLanguage: 'en',
        targetLanguage: 'zh-Hans',
        priority: 'batch',
        glossaryIds: ['gloss-1'],
        glossaryContext: 'video',
        useCache: true,
        enableAIContext: false,
        enableNativeBatch: false,
        skipLanguageDetection: true,
        subtitleContext: 'prev',
        discourseContext: 'disc',
      }),
      onSegment,
    );

    // interactive priority & empty document / omitted context / fallback sourceLanguage
    mocks.translateTextBatchStreaming.mockClear();
    vi.stubGlobal('document', undefined);
    mocks.config.videoService = '';
    mocks.config.service = 'openai';
    await translateVideoTextBatchWithFallback(['A', 'B'], signal, undefined, {prefetch: false}, onSegment);
    expect(mocks.translateTextBatchStreaming).toHaveBeenCalledWith(
      ['A', 'B'],
      '视频字幕：',
      expect.objectContaining({priority: 'interactive', sourceLanguage: 'en'}),
      onSegment,
    );

    // Fallback: no onSegment
    mocks.translateTextBatchStreaming.mockClear();
    await expect(translateVideoTextBatchWithFallback(['A', 'B'], signal, 'en')).resolves.toEqual(['译1', '译2']);
    expect(mocks.translateTextBatchStreaming).not.toHaveBeenCalled();
    expect(mocks.translateVideoTextBatch).toHaveBeenCalledTimes(1);

    // Fallback: single item
    await translateVideoTextBatchWithFallback(['Only one'], signal, 'en', undefined, onSegment);
    expect(mocks.translateVideoTextBatch).toHaveBeenCalledTimes(2);

    // Fallback: MT service
    mocks.config.videoService = 'google';
    await translateVideoTextBatchWithFallback(['A', 'B'], signal, 'en', undefined, onSegment);
    expect(mocks.translateVideoTextBatch).toHaveBeenCalledTimes(3);

    // Custom OpenAI-compatible service also uses streaming when onSegment is provided
    mocks.translateTextBatchStreaming.mockClear();
    mocks.config.videoService = 'custom:my-llm';
    mocks.config.customOpenAIProviders = [{
      id: 'custom:my-llm',
      name: 'My LLM',
      endpoint: 'https://llm.example/v1/chat/completions',
      models: ['m1'],
    }];
    await expect(translateVideoTextBatchWithFallback(['A', 'B'], signal, 'en', undefined, onSegment)).resolves.toEqual(['流1', '流2']);
    expect(mocks.translateTextBatchStreaming).toHaveBeenCalledTimes(1);
    expect(mocks.translateVideoTextBatch).toHaveBeenCalledTimes(3);

    // Translation-only AI model (huanYuanTranslation) and < 2 non-blank origins fall back cleanly
    mocks.translateTextBatchStreaming.mockClear();
    mocks.config.videoService = 'huanYuanTranslation';
    await translateVideoTextBatchWithFallback(['A', 'B'], signal, 'en', undefined, onSegment);
    expect(mocks.translateTextBatchStreaming).not.toHaveBeenCalled();
    expect(mocks.translateVideoTextBatch).toHaveBeenCalledTimes(4);

    mocks.config.videoService = 'openai';
    await translateVideoTextBatchWithFallback(['Only real', '   '], signal, 'en', undefined, onSegment);
    expect(mocks.translateTextBatchStreaming).not.toHaveBeenCalled();
    expect(mocks.translateVideoTextBatch).toHaveBeenCalledTimes(5);

    // Missing streaming export falls back cleanly to translateVideoTextBatch
    const savedClient = await import('@/src/services/translation/client');
    const origStreaming = savedClient.translateTextBatchStreaming;
    Object.defineProperty(savedClient, 'translateTextBatchStreaming', {value: undefined, configurable: true});
    try {
      await translateVideoTextBatchWithFallback(['A', 'B'], signal, 'en', undefined, onSegment);
      expect(mocks.translateVideoTextBatch).toHaveBeenCalledTimes(6);
    } finally {
      Object.defineProperty(savedClient, 'translateTextBatchStreaming', {value: origStreaming, configurable: true});
    }
  });
});

describe('liveCaptionDebounce', () => {
  it('识别句末标点、递增前缀与 YouTube 直播播放器', () => {
    expect(endsWithSentencePunctuation('Hello world.')).toBe(true);
    expect(endsWithSentencePunctuation('真的吗？"')).toBe(true);
    expect(endsWithSentencePunctuation('Still speaking')).toBe(false);

    expect(isGrowingCaptionPrefix('I think', 'I think we should')).toBe(true);
    expect(isGrowingCaptionPrefix('  I   think ', 'i think we')).toBe(true);
    expect(isGrowingCaptionPrefix('', 'I think')).toBe(false);
    expect(isGrowingCaptionPrefix('I think', 'I think')).toBe(false);
    expect(isGrowingCaptionPrefix('I think', 'Completely new')).toBe(false);

    expect(isYoutubeLivePlayer({classList: {contains: (cls: string) => cls === 'ytp-live'} as unknown as DOMTokenList}, null)).toBe(true);
    expect(isYoutubeLivePlayer({classList: {contains: () => false} as unknown as DOMTokenList}, {duration: Infinity})).toBe(true);
    expect(isYoutubeLivePlayer({classList: {contains: () => false} as unknown as DOMTokenList}, {duration: 120})).toBe(false);
    expect(isYoutubeLivePlayer(null, undefined)).toBe(false);
  });

  it('点播维持 80/240ms；直播递增前缀防抖且上限 650ms，句末与非前缀换句立即冲洗', () => {
    // VOD keeps base stability window
    expect(resolveCaptionStabilityDelay({
      previousSource: 'Hello',
      nextSource: 'Hello world',
      startedAtMs: undefined,
      nowMs: 100,
      isYoutubeLive: false,
      baseStabilityMs: 80,
      baseMaxWaitMs: 240,
    })).toEqual({delayMs: 80, resetStartedAt: true});
    expect(resolveCaptionStabilityDelay({
      previousSource: 'Hello',
      nextSource: 'Hello world',
      startedAtMs: 100,
      nowMs: 310,
      isYoutubeLive: false,
      baseStabilityMs: 80,
      baseMaxWaitMs: 240,
    })).toEqual({delayMs: 30, resetStartedAt: false});

    // Live: first partial waits settle ms
    expect(resolveCaptionStabilityDelay({
      previousSource: '',
      nextSource: 'I',
      startedAtMs: undefined,
      nowMs: 1_000,
      isYoutubeLive: true,
      baseStabilityMs: 80,
      baseMaxWaitMs: 240,
    })).toEqual({delayMs: LIVE_CAPTION_SETTLE_MS, resetStartedAt: true});

    // Live: growing prefix debounces up to max wait 650ms
    expect(resolveCaptionStabilityDelay({
      previousSource: 'I think',
      nextSource: 'I think we',
      startedAtMs: 1_000,
      nowMs: 1_200,
      isYoutubeLive: true,
      baseStabilityMs: 80,
      baseMaxWaitMs: 240,
    })).toEqual({delayMs: LIVE_CAPTION_SETTLE_MS, resetStartedAt: false});
    expect(resolveCaptionStabilityDelay({
      previousSource: 'I think we',
      nextSource: 'I think we should',
      startedAtMs: 1_000,
      nowMs: 1_550,
      isYoutubeLive: true,
      baseStabilityMs: 80,
      baseMaxWaitMs: 240,
    })).toEqual({delayMs: LIVE_CAPTION_MAX_WAIT_MS - 550, resetStartedAt: false});
    expect(resolveCaptionStabilityDelay({
      previousSource: 'I think we should',
      nextSource: 'I think we should go',
      startedAtMs: 1_000,
      nowMs: 1_900,
      isYoutubeLive: true,
      baseStabilityMs: 80,
      baseMaxWaitMs: 240,
    })).toEqual({delayMs: 0, resetStartedAt: false});

    // Live: sentence punctuation flushes immediately
    expect(resolveCaptionStabilityDelay({
      previousSource: 'I think we',
      nextSource: 'I think we should go.',
      startedAtMs: 1_000,
      nowMs: 1_100,
      isYoutubeLive: true,
      baseStabilityMs: 80,
      baseMaxWaitMs: 240,
    })).toEqual({delayMs: 0, resetStartedAt: true});

    // Live: non-prefix shift flushes immediately
    expect(resolveCaptionStabilityDelay({
      previousSource: 'First speaker line',
      nextSource: 'Next speaker starts',
      startedAtMs: 1_000,
      nowMs: 1_100,
      isYoutubeLive: true,
      baseStabilityMs: 80,
      baseMaxWaitMs: 240,
    })).toEqual({delayMs: 0, resetStartedAt: true});
  });

  it('视频字幕流式批译尊重 videoThinkingEffort 独立覆盖并在 inherit 时回落到模型默认', async () => {
    mocks.config.videoService = 'gemini';
    mocks.config.model = {gemini: 'gemini-3.8-flash'};
    mocks.config.modelThinking = {gemini: {'gemini-3.8-flash': 'high'}};
    mocks.config.videoThinkingEffort = 'low';
    await translateVideoTextBatchWithFallback(['One', 'Two'], undefined, 'en', {prefetch: true}, vi.fn());
    expect(mocks.translateTextBatchStreaming).toHaveBeenLastCalledWith(
      ['One', 'Two'],
      expect.any(String),
      expect.objectContaining({thinkingOverride: 'low'}),
      expect.any(Function),
    );
    mocks.config.videoThinkingEffort = 'inherit';
    await translateVideoTextBatchWithFallback(['One', 'Two'], undefined, 'en', {prefetch: true}, vi.fn());
    expect(mocks.translateTextBatchStreaming).toHaveBeenLastCalledWith(
      ['One', 'Two'],
      expect.any(String),
      expect.objectContaining({thinkingOverride: 'high'}),
      expect.any(Function),
    );
  });
});
