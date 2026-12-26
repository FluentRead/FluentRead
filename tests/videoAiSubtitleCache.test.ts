/**
 * @file tests/videoAiSubtitleCache.test.ts
 * 文件职责：验证完整视频 AI 字幕持久缓存的稳定身份、规范化、TTL/LRU 和后台消息边界。
 * 主要内容：使用 fake-indexeddb 覆盖防临时 blob 键、模型/视频源语言隔离、完整 cue 白名单、统计和清空。
 * 模块边界：测试不启动浏览器、不读取音频、不调用 Whisper 或翻译服务。
 */
import 'fake-indexeddb/auto';
import {afterEach, describe, expect, it} from 'vitest';
import {
  VIDEO_AI_SUBTITLE_CACHE_CLEAR_MESSAGE,
  VIDEO_AI_SUBTITLE_CACHE_GET_MESSAGE,
  VIDEO_AI_SUBTITLE_CACHE_SET_MESSAGE,
  VIDEO_AI_SUBTITLE_CACHE_STATS_MESSAGE,
  createVideoAiSubtitleCacheHandlers,
} from '@/src/features/video-subtitle/background/cacheHandlers';
import {
  FluentReadVideoAiSubtitleCacheDatabase,
  VIDEO_AI_SUBTITLE_CACHE_DATABASE_VERSION,
  VIDEO_AI_SUBTITLE_CACHE_MAX_ENTRIES,
  VIDEO_AI_SUBTITLE_CACHE_TTL_MS,
  VideoAiSubtitleCacheRepository,
} from '@/src/features/video-subtitle/background/transcriptionCache';
import {
  VIDEO_AI_SUBTITLE_CACHE_MAX_CUES,
  buildVideoAiSubtitleCacheIdentity,
  buildVideoAiSubtitleVideoKey,
  computeLocalMediaCacheFingerprint,
  normalizeCacheMediaUrl,
  normalizeCompletedVideoAiSubtitleCues,
  stableUrl,
} from '@/src/features/video-subtitle/transcriptionCache';

const databases: FluentReadVideoAiSubtitleCacheDatabase[] = [];
let sequence = 0;

afterEach(async () => {
  await Promise.all(databases.splice(0).map(async (database) => {
    database.close();
    await database.delete();
  }));
});

function repository(): VideoAiSubtitleCacheRepository {
  const database = new FluentReadVideoAiSubtitleCacheDatabase(`VideoAiSubtitleCacheTest-${++sequence}`);
  databases.push(database);
  return new VideoAiSubtitleCacheRepository(database);
}

function request(overrides: Record<string, unknown> = {}) {
  return {
    source: {statusUrl: 'https://x.com/example/status/12345', mediaId: '67890', poster: 'https://pbs.twimg.com/ext_tw_video_thumb/67890/pu/img.jpg'},
    model: 'tiny',
    videoSourceLanguage: 'auto',
    ...overrides,
  };
}

function cue(text = 'A complete sentence.', overrides: Record<string, unknown> = {}) {
  return {startMs: 0, durationMs: 1_000, spokenEndMs: 1_000, text, ...overrides};
}

describe('video AI subtitle cache identity', () => {
  it('prefers stable status/media identity and rejects ephemeral sources', () => {
    expect(VIDEO_AI_SUBTITLE_CACHE_MAX_CUES).toBe(12_000);
    expect(VIDEO_AI_SUBTITLE_CACHE_MAX_ENTRIES).toBe(256);
    expect(VIDEO_AI_SUBTITLE_CACHE_TTL_MS).toBe(30 * 24 * 60 * 60 * 1000);
    expect(VIDEO_AI_SUBTITLE_CACHE_DATABASE_VERSION).toBe(2);
    expect(buildVideoAiSubtitleVideoKey({statusUrl: 'https://x.com/a/status/12345', mediaId: '67890', directSource: 'blob:https://x.com/temp'}))
      .toBe('media:67890');
    expect(buildVideoAiSubtitleVideoKey({poster: 'https://pbs.twimg.com/ext_tw_video_thumb/67890/pu/img.jpg'}))
      .toBe('media:67890');
    expect(buildVideoAiSubtitleVideoKey({directSource: 'https://video.twimg.com/ext_tw_video/67890/pu/vid.mp4?token=ephemeral'}))
      .toBe('media:67890');
    expect(buildVideoAiSubtitleVideoKey({poster: 'https://cdn.example.test/poster.jpg'}))
      .toBe('poster:https://cdn.example.test/poster.jpg');
    expect(buildVideoAiSubtitleVideoKey({statusUrl: 'https://x.com/a/status/12345'}))
      .toBeNull();
    expect(buildVideoAiSubtitleVideoKey({statusUrl: 'https://x.com/a/status/12345', videoIndex: '2'}))
      .toBe('tweet:12345:video:2');
    expect(buildVideoAiSubtitleVideoKey({directSource: 'https://cdn.example.test/video.mp4'}))
      .toBe('source:https://cdn.example.test/video.mp4');
    expect(buildVideoAiSubtitleVideoKey({directSource: 'ftp://cdn.example.test/video.mp4'})).toBeNull();
    expect(buildVideoAiSubtitleVideoKey({directSource: 'blob:https://x.com/temporary'})).toBeNull();
    expect(buildVideoAiSubtitleVideoKey({directSource: 'data:video/mp4;base64,abc'})).toBeNull();
    expect(buildVideoAiSubtitleVideoKey({directSource: 'not a URL'})).toBeNull();
    expect(buildVideoAiSubtitleCacheIdentity(request({source: {mediaId: 'stream:1'}}))).toBeNull();
    expect(buildVideoAiSubtitleCacheIdentity(request({source: {mediaId: 'blob:https://example.test/1'}}))).toBeNull();
    expect(buildVideoAiSubtitleCacheIdentity(request({source: {mediaId: 'data:video/mp4;base64,AA=='}}))).toBeNull();
  });

  it('normalizes signed HTML media URLs while retaining stable identity params', () => {
    expect(stableUrl('https://cdn.example.test/v.mp4?token=abc#frag')).toBe('https://cdn.example.test/v.mp4');
    expect(normalizeCacheMediaUrl('https://cdn.example.test/play?b=2&id=42&Expires=999&Signature=sig&Key-Pair-Id=K1&Policy=p&token=t&X-Amz-Signature=s&X-Goog-Credential=c&X-Ms-Sig=m#t=10'))
      .toBe('https://cdn.example.test/play?b=2&id=42');
    expect(normalizeCacheMediaUrl('https://cdn.example.test/play?id=42&b=2&sig=new'))
      .toBe('https://cdn.example.test/play?b=2&id=42');
    expect(normalizeCacheMediaUrl('https://cdn.example.test/play?id=99&sig=new'))
      .toBe('https://cdn.example.test/play?id=99');
    expect(normalizeCacheMediaUrl('blob:https://cdn.example.test/abc')).toBe('');
    expect(normalizeCacheMediaUrl('data:audio/wav;base64,abc')).toBe('');
    expect(normalizeCacheMediaUrl('ftp://cdn.example.test/v.mp4')).toBe('');
    expect(normalizeCacheMediaUrl('not a url')).toBe('');
    expect(normalizeCacheMediaUrl('')).toBe('');
  });

  it('computes bounded streaming SHA-256 fingerprints for empty, small, medium, and large blobs', async () => {
    const empty = new Blob([]);
    expect(await computeLocalMediaCacheFingerprint(empty)).toMatch(/^local:0:[a-f0-9]{64}$/);

    const small = new Blob([new Uint8Array(128).fill(7)]);
    expect(await computeLocalMediaCacheFingerprint(small)).toMatch(/^local:128:[a-f0-9]{64}$/);

    const medium = new Blob([new Uint8Array(100_000).fill(3)]);
    const mediumReadRanges: Array<[number | undefined, number | undefined]> = [];
    const origMediumSlice = medium.slice.bind(medium);
    medium.slice = ((start?: number, end?: number, type?: string) => {
      mediumReadRanges.push([start, end]);
      return origMediumSlice(start, end, type);
    }) as typeof medium.slice;
    expect(await computeLocalMediaCacheFingerprint(medium)).toMatch(/^local:100000:[a-f0-9]{64}$/);
    expect(mediumReadRanges).toEqual([[0, 100_000]]);

    const largeSize = 512 * 1024;
    const largeBytes = new Uint8Array(largeSize);
    largeBytes[0] = 1;
    largeBytes[largeSize >> 1] = 2;
    largeBytes[largeSize - 1] = 3;
    const large = new Blob([largeBytes]);
    const readBytes = {total: 0, slices: 0};
    const origSlice = large.slice.bind(large);
    large.slice = ((start?: number, end?: number, type?: string) => {
      readBytes.slices += 1;
      readBytes.total += (end ?? largeSize) - (start ?? 0);
      return origSlice(start, end, type);
    }) as typeof large.slice;
    const fpA = await computeLocalMediaCacheFingerprint(large);
    expect(fpA).toMatch(/^local:524288:[a-f0-9]{64}$/);
    expect(readBytes.slices).toBe(3);
    expect(readBytes.total).toBe(3 * 64 * 1024);

    largeBytes[largeSize >> 1] = 9;
    const fpB = await computeLocalMediaCacheFingerprint(new Blob([largeBytes]));
    expect(fpB).not.toBe(fpA);
  });

  it('isolates model and video source language in the schema key', () => {
    const tiny = buildVideoAiSubtitleCacheIdentity(request());
    const base = buildVideoAiSubtitleCacheIdentity(request({model: 'base'}));
    const korean = buildVideoAiSubtitleCacheIdentity(request({videoSourceLanguage: 'ko'}));
    expect(tiny?.videoKey).toBe('media:67890');
    expect(tiny?.sourceLanguage).toBe('auto');
    expect(base?.model).toBe('base');
    expect(korean?.sourceLanguage).toBe('ko');
    expect(buildVideoAiSubtitleCacheIdentity(request({videoSourceLanguage: undefined, sourceLanguage: 'EN'}))?.sourceLanguage).toBe('en');
    expect(buildVideoAiSubtitleCacheIdentity(request({videoSourceLanguage: undefined, sourceLanguage: ''}))?.sourceLanguage).toBe('auto');
    expect(tiny?.schemaFingerprint).not.toBe('video-ai-cues-v0');
  });
});

describe('video AI subtitle cache repository', () => {
  it('does not restore old fixed-language results after the recognition strategy changes, and separates Small', async () => {
    const cache = repository();
    for (const model of ['tiny', 'base']) {
      await cache.set(request({model}), [cue('Old fixed-language result.')], 1_000);
      const entry = (await cache.database.entries.toArray()).find(item => item.model === model)!;
      await cache.database.entries.delete(entry.key);
      const legacyKey = entry.key.replace('video-ai-cues-v2|', 'video-ai-cues-v1|');
      await cache.database.entries.put({...entry, key: legacyKey, schemaFingerprint: 'video-ai-cues-v1'} as never);
      await expect(cache.get(request({model}), 1_100)).resolves.toBeNull();
    }
    for (const model of ['tiny', 'base', 'small']) {
      const text = `Current ${model} result.`;
      await expect(cache.set(request({model}), [cue(text)], 1_200)).resolves.toBe(true);
      await expect(cache.get(request({model}), 1_300)).resolves.toEqual([cue(text)]);
    }
  });

  it('stores only complete normalized cues and returns defensive copies', async () => {
    const repositoryInstance = repository();
    const value = [cue('  Complete   sentence.  '), cue('Partial sentence.', {startMs: 2_000, partial: true})];
    await expect(repositoryInstance.set(request(), value, 1_000)).resolves.toBe(false);
    await expect(repositoryInstance.set(request(), [cue('  Complete   sentence.  ')], 1_000)).resolves.toBe(true);
    await expect(repositoryInstance.set(request(), [cue('Complete sentence updated.')], 1_500)).resolves.toBe(true);
    const loaded = await repositoryInstance.get(request(), 1_100);
    expect(loaded).toEqual([cue('Complete sentence updated.')]);
    loaded![0].text = 'mutated outside';
    expect((await repositoryInstance.get(request(), 1_600))![0].text).toBe('Complete sentence updated.');
    expect(normalizeCompletedVideoAiSubtitleCues([cue('bad', {partial: true})])).toEqual([]);
    const oversized = Array.from({length: 12_001}, (_, index) => cue(`Cue ${index}.`, {startMs: index * 1_000}));
    expect(normalizeCompletedVideoAiSubtitleCues(oversized)).toEqual([]);
    await expect(repositoryInstance.set(request(), oversized, 2_000)).resolves.toBe(false);
    expect((await repositoryInstance.stats(1_200)).bytes).toBeGreaterThan(0);
    expect(await repositoryInstance.get(request({source: {}}), 1_200)).toBeNull();
  });

  it('uses smart reuse safely without returning lower-precision models or wrong explicit languages', async () => {
    const cache = repository();
    // 1. auto falls back to most recently updated explicit language for same (videoKey, model)
    await cache.set(request({source: {mediaId: 'smart-1'}, model: 'tiny', videoSourceLanguage: 'ja'}), [cue('Tiny JA.')], 1_000);
    await cache.set(request({source: {mediaId: 'smart-1'}, model: 'tiny', videoSourceLanguage: 'en'}), [cue('Tiny EN.')], 2_000);
    expect(await cache.get(request({source: {mediaId: 'smart-1'}, model: 'tiny', videoSourceLanguage: 'auto'}), 2_500))
      .toEqual([cue('Tiny EN.')]);
    // Same model explicit language beats older explicit language even when inspected out of order
    await cache.set(request({source: {mediaId: 'smart-1'}, model: 'tiny', videoSourceLanguage: 'ko'}), [cue('Tiny KO.')], 1_500);
    expect(await cache.get(request({source: {mediaId: 'smart-1'}, model: 'tiny', videoSourceLanguage: 'auto'}), 2_500))
      .toEqual([cue('Tiny EN.')]);
    // Explicit request never returns a different explicit language or auto
    expect(await cache.get(request({source: {mediaId: 'smart-1'}, model: 'tiny', videoSourceLanguage: 'fr'}), 2_500)).toBeNull();
    // Higher-precision request (base / small) never returns tiny
    expect(await cache.get(request({source: {mediaId: 'smart-1'}, model: 'base', videoSourceLanguage: 'en'}), 2_500)).toBeNull();
    expect(await cache.get(request({source: {mediaId: 'smart-1'}, model: 'small', videoSourceLanguage: 'auto'}), 2_500)).toBeNull();

    // 2. tiny / base miss falls back to higher-precision small for same language or auto -> explicit
    await cache.set(request({source: {mediaId: 'smart-2'}, model: 'small', videoSourceLanguage: 'en'}), [cue('Small EN.')], 3_000);
    expect(await cache.get(request({source: {mediaId: 'smart-2'}, model: 'tiny', videoSourceLanguage: 'en'}), 3_100))
      .toEqual([cue('Small EN.')]);
    expect(await cache.get(request({source: {mediaId: 'smart-2'}, model: 'base', videoSourceLanguage: 'en'}), 3_100))
      .toEqual([cue('Small EN.')]);
    expect(await cache.get(request({source: {mediaId: 'smart-2'}, model: 'tiny', videoSourceLanguage: 'auto'}), 3_100))
      .toEqual([cue('Small EN.')]);
    expect(await cache.get(request({source: {mediaId: 'smart-2'}, model: 'base', videoSourceLanguage: 'ja'}), 3_100)).toBeNull();

    // 3. Same-model explicit language beats higher-precision model on auto request
    await cache.set(request({source: {mediaId: 'smart-2'}, model: 'tiny', videoSourceLanguage: 'ja'}), [cue('Tiny JA.')], 3_200);
    expect(await cache.get(request({source: {mediaId: 'smart-2'}, model: 'tiny', videoSourceLanguage: 'auto'}), 3_300))
      .toEqual([cue('Tiny JA.')]);

    // 4. Expired fallback candidates are ignored during read-only get
    expect(await cache.get(request({source: {mediaId: 'smart-2'}, model: 'tiny', videoSourceLanguage: 'en'}), 3_000 + VIDEO_AI_SUBTITLE_CACHE_TTL_MS))
      .toBeNull();
  });

  it('persists partial checkpoints without overwriting complete entries and hides partials unless requested', async () => {
    const cache = repository();
    const req = request({source: {mediaId: 'ckpt-1'}, model: 'base', videoSourceLanguage: 'en'});
    await expect(cache.checkpoint(req, [cue('Window 1.')], 1_000)).resolves.toBe(true);
    // Complete lookup ignores partial checkpoint
    expect(await cache.get(req, 1_100)).toBeNull();
    // Explicit includePartial returns checkpoint
    expect(await cache.get(req, 1_100, {includePartial: true})).toEqual([cue('Window 1.')]);
    // Complete write replaces partial checkpoint cleanly
    await expect(cache.set(req, [cue('All windows.')], 1_200)).resolves.toBe(true);
    expect(await cache.get(req, 1_300)).toEqual([cue('All windows.')]);
    // Subsequent partial checkpoint must NOT overwrite an active complete entry
    await expect(cache.checkpoint(req, [cue('Regressed partial.')], 1_400)).resolves.toBe(false);
    expect(await cache.get(req, 1_500)).toEqual([cue('All windows.')]);
    // Higher-precision complete entry beats exact partial entry when includePartial is true
    const tinyReq = request({source: {mediaId: 'ckpt-2'}, model: 'tiny', videoSourceLanguage: 'en'});
    await cache.checkpoint(tinyReq, [cue('Tiny partial.')], 2_000);
    await cache.set(request({source: {mediaId: 'ckpt-2'}, model: 'small', videoSourceLanguage: 'en'}), [cue('Small complete.')], 2_100);
    expect(await cache.get(tinyReq, 2_200, {includePartial: true})).toEqual([cue('Small complete.')]);
  });

  it('expires entries and evicts oldest updated entries at the 256 bound via key-only pruning', async () => {
    const repositoryInstance = repository();
    const now = 10_000;
    await repositoryInstance.set(request({source: {mediaId: 'old'} }), [cue()], now - VIDEO_AI_SUBTITLE_CACHE_TTL_MS - 1);
    expect(await repositoryInstance.get(request({source: {mediaId: 'old'} }), now)).toBeNull();
    for (let index = 0; index <= VIDEO_AI_SUBTITLE_CACHE_MAX_ENTRIES; index += 1) {
      await repositoryInstance.set(request({source: {mediaId: `m-${index}`} }), [cue(`Cue ${index}.`)], now + index);
    }
    expect((await repositoryInstance.stats(now + 1_000)).entries).toBe(VIDEO_AI_SUBTITLE_CACHE_MAX_ENTRIES);
    expect(await repositoryInstance.get(request({source: {mediaId: 'm-0'} }), now + 1_000)).toBeNull();
    expect(await repositoryInstance.get(request({source: {mediaId: `m-${VIDEO_AI_SUBTITLE_CACHE_MAX_ENTRIES}`} }), now + 1_000)).toHaveLength(1);
    await repositoryInstance.clear();
    expect((await repositoryInstance.stats(now + 1_001)).entries).toBe(0);
  });
});

describe('video AI subtitle cache background handlers', () => {
  it('implements typed get/set/stats/clear messages including partial checkpoints without exposing audio', async () => {
    const repositoryInstance = repository();
    const handlers = createVideoAiSubtitleCacheHandlers(repositoryInstance);
    const find = (type: string) => handlers.find((handler) => handler.type === type)!;
    const invoke = (type: string, message: any) => find(type).handle(message, undefined);
    const input = request();
    await expect(invoke(VIDEO_AI_SUBTITLE_CACHE_SET_MESSAGE, {...input, cues: [cue('Partial.')], partial: true})).resolves.toEqual({success: true, cached: true});
    await expect(invoke(VIDEO_AI_SUBTITLE_CACHE_GET_MESSAGE, input)).resolves.toMatchObject({success: true, hit: false, cues: []});
    await expect(invoke(VIDEO_AI_SUBTITLE_CACHE_GET_MESSAGE, {...input, includePartial: true})).resolves.toMatchObject({success: true, hit: true, cues: [cue('Partial.')]});
    await expect(invoke(VIDEO_AI_SUBTITLE_CACHE_SET_MESSAGE, {...input, cues: [cue()]})).resolves.toEqual({success: true, cached: true});
    const loaded = await invoke(VIDEO_AI_SUBTITLE_CACHE_GET_MESSAGE, input);
    expect(loaded).toMatchObject({success: true, hit: true, cues: [cue()]});
    expect(loaded).not.toHaveProperty('audio');
    expect(await invoke(VIDEO_AI_SUBTITLE_CACHE_STATS_MESSAGE, {})).toMatchObject({success: true, stats: {entries: 1, maxEntries: 256, ttlMs: 30 * 24 * 60 * 60 * 1000}});
    expect(await invoke(VIDEO_AI_SUBTITLE_CACHE_CLEAR_MESSAGE, {})).toEqual({success: true});
    expect(await invoke(VIDEO_AI_SUBTITLE_CACHE_GET_MESSAGE, input)).toMatchObject({success: true, hit: false, cues: []});
    await expect(invoke(VIDEO_AI_SUBTITLE_CACHE_GET_MESSAGE, null)).rejects.toThrow('身份无效');
    await expect(invoke(VIDEO_AI_SUBTITLE_CACHE_GET_MESSAGE, {source: {}})).resolves.toMatchObject({success: true, hit: false, cacheKey: null});
    await expect(invoke(VIDEO_AI_SUBTITLE_CACHE_SET_MESSAGE, {...input, cues: {error: true}})).resolves.toEqual({success: true, cached: false});
    await expect(invoke(VIDEO_AI_SUBTITLE_CACHE_GET_MESSAGE, {source: 'bad'})).rejects.toThrow('source 无效');
  });
});

describe('native ASR cache identity isolation', () => {
  const native = {provider: 'native-qwen', model: 'Qwen/Qwen3-ASR-1.7B', nativeBaseUrl: 'http://127.0.0.1:8000/v1/'};
  it('normalizes native identity without conflating it with browser models', () => {
    const identity = buildVideoAiSubtitleCacheIdentity(request({...native, videoSourceLanguage: 'EN'}));
    expect(buildVideoAiSubtitleCacheIdentity(request({...native, videoSourceLanguage: undefined, sourceLanguage: 'EN'}))).toEqual(identity);
    expect(identity).toEqual({videoKey: 'media:67890', model: native.model, provider: 'native-qwen',
      nativeBaseUrl: 'http://127.0.0.1:8000', sourceLanguage: 'en', schemaFingerprint: 'video-native-qwen-text-v1'});
    expect(buildVideoAiSubtitleCacheIdentity(request({provider: 'browser'}))).toEqual(buildVideoAiSubtitleCacheIdentity(request()));
    expect(buildVideoAiSubtitleCacheIdentity(request({provider: 'unknown'}))).toBeNull();
    for (const nativeBaseUrl of [undefined, '', 'https://remote.example.com']) {
      expect(buildVideoAiSubtitleCacheIdentity(request({...native, nativeBaseUrl}))).toBeNull();
    }
    expect(buildVideoAiSubtitleCacheIdentity(request({...native, model: 'tiny'}))).toBeNull();
  });
});

it('native cache reuses only equivalent endpoint, language and provider identities', async () => {
  const cache = repository();
  const native = {provider: 'native-qwen', model: 'Qwen/Qwen3-ASR-1.7B',
    nativeBaseUrl: 'http://127.0.0.1:8000/v1/', videoSourceLanguage: 'en'};
  await expect(cache.set(request(native), [cue('Native result.')], 1000)).resolves.toBe(true);
  await expect(cache.get(request({...native, nativeBaseUrl: 'http://127.0.0.1:8000'}), 1100)).resolves.toEqual([cue('Native result.')]);
  await expect(cache.get(request({...native, nativeBaseUrl: 'http://127.0.0.1:9000'}), 1100)).resolves.toBeNull();
  await expect(cache.get(request({...native, videoSourceLanguage: 'ja'}), 1100)).resolves.toBeNull();
  await expect(cache.get(request({provider: 'browser', videoSourceLanguage: 'en'}), 1100)).resolves.toBeNull();
  await expect(cache.get(request({...native, videoSourceLanguage: 'auto'}), 1100)).resolves.toEqual([cue('Native result.')]);
});
