import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import CryptoJS from 'crypto-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TRANSLATION_CACHE_MAX_BYTES as TRANSLATION_CACHE_MAX_BYTES,
  DEFAULT_TRANSLATION_CACHE_MAX_ENTRIES as TRANSLATION_CACHE_MAX_ENTRIES,
} from '@/src/core/config/translationCache';
import {
  TRANSLATION_CACHE_MAX_ENTRY_BYTES,
  TRANSLATION_CACHE_MEMORY_ENTRIES,
  TRANSLATION_CACHE_TTL_MS,
  TRANSLATION_CACHE_VIDEO_TTL_MS,
  TRANSLATION_CACHE_TOUCH_FLUSH_MS,
  buildTranslationCacheKey,
  canonicalize,
  translationCache,
  translationCacheDb,
  type TranslationCacheRecord,
} from '@/src/services/translation/cache';

function record(
  key: string,
  overrides: Partial<TranslationCacheRecord> = {},
): TranslationCacheRecord {
  const createdAt = overrides.createdAt ?? 1_000;
  const translation = overrides.translation ?? `译文-${key}`;
  return {
    key,
    translation,
    createdAt,
    lastAccessedAt: overrides.lastAccessedAt ?? createdAt,
    expiresAt: overrides.expiresAt ?? createdAt + TRANSLATION_CACHE_TTL_MS,
    byteSize: overrides.byteSize ?? key.length + translation.length,
  };
}

async function resetCache(): Promise<void> {
  await translationCache.setLimits({ maxBytes: TRANSLATION_CACHE_MAX_BYTES, maxEntries: TRANSLATION_CACHE_MAX_ENTRIES }, 0).catch(() => undefined);
  await translationCache.clear().catch(() => undefined);
  await translationCacheDb.entries.clear().catch(() => undefined);
}

describe('translation cache identity', () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await resetCache();
  });

  it('canonicalizes every supported primitive and structural type deterministically', () => {
    const symbol = Symbol('cache');
    const fn = function cacheIdentity() { return 'ignored'; };

    expect(canonicalize(null)).toBe('null');
    expect(canonicalize(undefined)).toBe('null');
    expect(canonicalize('a"b')).toBe(JSON.stringify('a"b'));
    expect(canonicalize(42)).toBe('42');
    expect(canonicalize(Number.NaN)).toBe('null');
    expect(canonicalize(true)).toBe('true');
    expect(canonicalize(10n)).toBe(JSON.stringify('10'));
    expect(canonicalize([1, undefined, 'x'])).toBe('[1,null,"x"]');
    expect(canonicalize({ b: 2, omitted: undefined, a: { z: false } }))
      .toBe('{"a":{"z":false},"b":2}');
    expect(canonicalize(symbol)).toBe(JSON.stringify(String(symbol)));
    expect(canonicalize(fn)).toBe(JSON.stringify(String(fn)));
  });

  it('uses an opaque versioned digest for every cache identity field', () => {
    const base = { sourceText: 'a_b', targetLanguage: 'zh-Hans', service: 'microsoft' };
    const key = buildTranslationCacheKey(base);

    expect(key).toMatch(/^v3:[0-9a-f]{64}$/);
    expect(buildTranslationCacheKey({ ...base, sourceText: 'a' })).not.toBe(key);
    expect(buildTranslationCacheKey({ ...base, targetLanguage: 'en' })).not.toBe(key);
    expect(buildTranslationCacheKey({ ...base, service: 'google' })).not.toBe(key);
  });

  it('does not reuse pre-migration traditional identities that may contain simplified or Cantonese output', async () => {
    const identity = {sourceText: 'The network settings', sourceLanguage: 'en', targetLanguage: 'zh-Hant', service: 'tongyi', model: 'qwen-mt-plus'};
    const legacyKey = `v2:${CryptoJS.SHA256(canonicalize({version: 2, ...identity})).toString(CryptoJS.enc.Hex)}`;
    await translationCacheDb.entries.put(record(legacyKey, {translation: '网络设置'}));
    const currentKey = buildTranslationCacheKey(identity);
    expect(currentKey).not.toBe(legacyKey);
    await expect(translationCache.get(currentKey, 2_000)).resolves.toBeNull();
    await expect(translationCache.set(currentKey, '網路設定', 2_000)).resolves.toBe(true);
    await expect(translationCache.get(currentKey, 3_000)).resolves.toBe('網路設定');
  });

  it('counts exact UTF-8 bytes even when TextEncoder is unavailable', async () => {
    vi.stubGlobal('TextEncoder', undefined);
    const asciiValue = 'x'.repeat(Math.floor(TRANSLATION_CACHE_MAX_ENTRY_BYTES / 2));
    await expect(translationCache.set('fallback-byte-size', asciiValue, 1_000)).resolves.toBe(true);
    await expect(translationCacheDb.entries.get('fallback-byte-size')).resolves.toMatchObject({
      byteSize: 'fallback-byte-size'.length + asciiValue.length,
    });
    const oversizedValue = 'x'.repeat(TRANSLATION_CACHE_MAX_ENTRY_BYTES);
    await expect(translationCache.set('fallback-oversized', oversizedValue, 1_000)).resolves.toBe(false);
    await expect(translationCacheDb.entries.get('fallback-oversized')).resolves.toBeUndefined();
  });
});

describe('translation cache persistence policy', () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await resetCache();
  });

  it('serves hot memory hits without reading IndexedDB and persists access order', async () => {
    await expect(translationCache.set('hot', '热译文', 1_000)).resolves.toBe(true);
    const getSpy = vi.spyOn(translationCacheDb.entries, 'get');

    await expect(translationCache.get('hot', 62_000)).resolves.toBe('热译文');

    expect(getSpy).not.toHaveBeenCalled();
    await vi.waitFor(async () => {
      await expect(translationCacheDb.entries.get('hot')).resolves.toMatchObject({ lastAccessedAt: 62_000 });
    });
  });

  it('loads cold IndexedDB hits promptly, merges their access-time writes, and promotes them to memory', async () => {
    await translationCacheDb.entries.bulkPut([record('cold', { lastAccessedAt: 1_000 }), record('cold-2', { lastAccessedAt: 1_000 })]);
    const bulkPut = vi.spyOn(translationCacheDb.entries, 'bulkPut');
    const update = vi.spyOn(translationCacheDb.entries, 'update');

    await expect(Promise.all([
      translationCache.get('cold', 65_000),
      translationCache.get('cold-2', 65_500),
    ])).resolves.toEqual(['译文-cold', '译文-cold-2']);
    await vi.waitFor(async () => {
      await expect(translationCacheDb.entries.get('cold')).resolves.toMatchObject({ lastAccessedAt: 65_000 });
      await expect(translationCacheDb.entries.get('cold-2')).resolves.toMatchObject({ lastAccessedAt: 65_500 });
    });
    // 同一时间窗内的命中只写一次库，不再逐条排队读写事务。
    expect(bulkPut).toHaveBeenCalledOnce();
    expect(update).not.toHaveBeenCalled();

    const getSpy = vi.spyOn(translationCacheDb.entries, 'get');
    await expect(translationCache.get('cold', 66_000)).resolves.toBe('译文-cold');
    expect(getSpy).not.toHaveBeenCalled();
  });

  it('serves and promotes a cold hit even when the asynchronous LRU touch fails', async () => {
    const failure = new Error('touch blocked');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await translationCacheDb.entries.put(record('cold-touch-failure'));
    vi.spyOn(translationCacheDb.entries, 'bulkPut').mockRejectedValueOnce(failure);

    await expect(translationCache.get('cold-touch-failure', 65_000)).resolves.toBe('译文-cold-touch-failure');
    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledWith('[FluentRead] translation cache read failed:', failure);
    });
    const getSpy = vi.spyOn(translationCacheDb.entries, 'get');
    await expect(translationCache.get('cold-touch-failure', 66_000)).resolves.toBe('译文-cold-touch-failure');
    expect(getSpy).not.toHaveBeenCalled();
  });

  it('expires hot records by TTL and removes their persistent copy asynchronously', async () => {
    await translationCache.set('hot-expired', '旧译文', 1_000);

    await expect(translationCache.get('hot-expired', 1_000 + TRANSLATION_CACHE_TTL_MS)).resolves.toBeNull();
    await vi.waitFor(async () => {
      await expect(translationCacheDb.entries.get('hot-expired')).resolves.toBeUndefined();
    });
  });

  it('expires cold records by expiresAt even when createdAt is still fresh', async () => {
    await translationCacheDb.entries.put(record('cold-expired', {
      createdAt: 10_000,
      lastAccessedAt: 10_000,
      expiresAt: 10_100,
    }));

    await expect(translationCache.get('cold-expired', 10_101)).resolves.toBeNull();
    await expect(translationCacheDb.entries.get('cold-expired')).resolves.toBeUndefined();
  });

  it('returns null for missing cold entries', async () => {
    await expect(translationCache.get('missing', 1_000)).resolves.toBeNull();
  });

  it('evicts the oldest hot-memory entry while keeping its IndexedDB copy readable', async () => {
    await translationCache.setLimits({ maxBytes: TRANSLATION_CACHE_MAX_BYTES, maxEntries: Math.max(TRANSLATION_CACHE_MAX_ENTRIES, TRANSLATION_CACHE_MEMORY_ENTRIES + 10) }, 1_000);
    const batch = Array.from({ length: TRANSLATION_CACHE_MEMORY_ENTRIES + 1 }, (_, index) => ({
      key: `memory-${index}`,
      value: `译文-${index}`,
    }));
    await translationCache.setMany(batch, 1_000);

    const getSpy = vi.spyOn(translationCacheDb.entries, 'get');
    await expect(translationCache.get('memory-0', 5_000)).resolves.toBe('译文-0');

    expect(getSpy).toHaveBeenCalledWith('memory-0');
  });

  it('rejects empty and oversized entries before writing', async () => {
    await expect(translationCache.set('empty', '', 1_000)).resolves.toBe(false);
    await expect(translationCache.set('too-large', 'x'.repeat(TRANSLATION_CACHE_MAX_ENTRY_BYTES), 1_000))
      .resolves.toBe(false);
    await expect(translationCacheDb.entries.count()).resolves.toBe(0);
  });

  it('bounds persistent entries by LRU count', async () => {
    const existing = Array.from({ length: TRANSLATION_CACHE_MAX_ENTRIES }, (_, index) => (
      record(`entry-${index}`, {
        createdAt: 1_000 + index,
        lastAccessedAt: 1_000 + index,
      })
    ));
    await translationCacheDb.entries.bulkPut(existing);

    await expect(translationCache.set('entry-new', '新译文', 10_000)).resolves.toBe(true);

    await expect(translationCacheDb.entries.count()).resolves.toBe(TRANSLATION_CACHE_MAX_ENTRIES);
    await expect(translationCacheDb.entries.get('entry-0')).resolves.toBeUndefined();
    await expect(translationCacheDb.entries.get('entry-new')).resolves.toBeDefined();
  });

  it('bounds persistent entries by declared byte size', async () => {
    await translationCacheDb.entries.bulkPut([
      record('byte-old', { lastAccessedAt: 1_000, byteSize: TRANSLATION_CACHE_MAX_BYTES - 1 }),
      record('byte-mid', { lastAccessedAt: 2_000, byteSize: 10 }),
    ]);

    await expect(translationCache.set('byte-new', '新译文', 3_000)).resolves.toBe(true);

    await expect(translationCacheDb.entries.get('byte-old')).resolves.toBeUndefined();
    await expect(translationCacheDb.entries.get('byte-mid')).resolves.toBeDefined();
    await expect(translationCacheDb.entries.get('byte-new')).resolves.toBeDefined();
  });

  it('keeps translating when IndexedDB read or write fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(translationCacheDb.entries, 'get').mockRejectedValueOnce(new Error('blocked read'));

    await expect(translationCache.get('read-failure', 1_000)).resolves.toBeNull();
    expect(warn).toHaveBeenCalledWith('[FluentRead] translation cache read failed:', expect.any(Error));

    vi.spyOn(translationCacheDb, 'transaction').mockRejectedValueOnce(new Error('quota'));
    await expect(translationCache.set('write-failure', '译文', 1_000)).resolves.toBe(false);
    expect(warn).toHaveBeenCalledWith('[FluentRead] translation cache write failed:', expect.any(Error));
  });

  it('cleanup removes expired records and stale memory entries', async () => {
    const now = 1_000 + TRANSLATION_CACHE_TTL_MS;
    await translationCacheDb.entries.put(record('db-expires-at', { expiresAt: now }));
    await translationCacheDb.entries.put(record('db-created-at', {
      createdAt: 1_000,
      expiresAt: 1_000 + 7 * TRANSLATION_CACHE_TTL_MS,
    }));
    await translationCache.set('memory-stale', '旧译文', 1_000);
    await translationCache.set('memory-live', '新译文', now - 1);

    await translationCache.cleanup(now);

    await expect(translationCacheDb.entries.get('db-expires-at')).resolves.toBeUndefined();
    await expect(translationCacheDb.entries.get('db-created-at')).resolves.toBeUndefined();
    await expect(translationCache.get('memory-live', now + 1)).resolves.toBe('新译文');

    const getSpy = vi.spyOn(translationCacheDb.entries, 'get');
    await expect(translationCache.get('memory-stale', now + 1)).resolves.toBeNull();
    expect(getSpy).toHaveBeenCalledWith('memory-stale');
  });

  it('cleanup degrades when IndexedDB cleanup fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(translationCacheDb.entries, 'where').mockImplementationOnce(() => {
      throw new Error('cleanup blocked');
    });

    await expect(translationCache.cleanup(10_000)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith('[FluentRead] translation cache cleanup failed:', expect.any(Error));
  });

  it('clear removes memory and IndexedDB entries', async () => {
    await translationCache.set('clear-me', '译文', 1_000);

    await expect(translationCache.clear()).resolves.toBeUndefined();

    await expect(translationCache.get('clear-me', 2_000)).resolves.toBeNull();
    await expect(translationCacheDb.entries.count()).resolves.toBe(0);
  });

  it('clear invalidates a deferred cold read without repopulating memory or IndexedDB', async () => {
    const staleRecord = record('clear-cold-race', { lastAccessedAt: 1_000 });
    await translationCacheDb.entries.put(staleRecord);
    let resolveRead!: (value: TranslationCacheRecord) => void;
    const deferredRead = new Promise<TranslationCacheRecord>((resolve) => {
      resolveRead = resolve;
    });
    const getSpy = vi.spyOn(translationCacheDb.entries, 'get')
      .mockReturnValueOnce(deferredRead as never);

    const read = translationCache.get('clear-cold-race', 5_000);
    await vi.waitFor(() => {
      expect(getSpy).toHaveBeenCalledWith('clear-cold-race');
    });

    await translationCache.clear();
    resolveRead(staleRecord);

    await expect(read).resolves.toBeNull();
    await expect(translationCacheDb.entries.count()).resolves.toBe(0);
    await expect(translationCache.get('clear-cold-race', 6_000)).resolves.toBeNull();
    expect(getSpy).toHaveBeenCalledTimes(2);
  });

  it('clear invalidates a write that entered the old epoch before its transaction starts', async () => {
    let releaseTransaction!: () => void;
    const transactionGate = new Promise<void>((resolve) => {
      releaseTransaction = resolve;
    });
    const transactionSpy = vi.spyOn(translationCacheDb, 'transaction').mockImplementationOnce((
      async (...args: unknown[]) => {
        await transactionGate;
        const scope = args.at(-1) as () => unknown;
        return scope();
      }
    ) as never);

    const staleWrite = translationCache.set('clear-write-race', '旧代译文', 5_000);
    await vi.waitFor(() => expect(transactionSpy).toHaveBeenCalledOnce());

    await translationCache.clear();
    releaseTransaction();

    await expect(staleWrite).resolves.toBe(false);
    await expect(translationCacheDb.entries.get('clear-write-race')).resolves.toBeUndefined();
    await expect(translationCache.get('clear-write-race', 6_000)).resolves.toBeNull();
  });

  it('clear rethrows IndexedDB failures after clearing memory', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(translationCacheDb.entries, 'clear').mockRejectedValueOnce(new Error('clear blocked'));

    await expect(translationCache.clear()).rejects.toThrow('clear blocked');
    expect(warn).toHaveBeenCalledWith('[FluentRead] translation cache clear failed:', expect.any(Error));
  });

  it('uses Date.now defaults for ordinary set and get calls', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(50_000);

    await expect(translationCache.set('default-now', '默认时间')).resolves.toBe(true);
    now.mockReturnValue(50_001);
    await expect(translationCache.get('default-now')).resolves.toBe('默认时间');
  });
});


describe('translation cache configurable storage limits', () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await resetCache();
  });

  it('reports UTF-8 bytes and entry totals, including replacement and clear', async () => {
    await expect(translationCache.getStats(1_000)).resolves.toEqual({
      bytes: 0, entries: 0, maxBytes: TRANSLATION_CACHE_MAX_BYTES, maxEntries: TRANSLATION_CACHE_MAX_ENTRIES,
    });
    await translationCache.set('same', 'hello', 1_000);
    await expect(translationCache.getStats(1_001)).resolves.toMatchObject({ bytes: 9, entries: 1 });
    await translationCache.set('same', '中文', 1_002);
    await expect(translationCache.getStats(1_003)).resolves.toMatchObject({ bytes: 10, entries: 1 });
    await translationCache.clear();
    await expect(translationCache.getStats(1_004)).resolves.toMatchObject({ bytes: 0, entries: 0 });
  });

  it('migrates a real v2 database and rebuilds its aggregate only once', async () => {
    await translationCache.clear();
    translationCacheDb.close();
    await Dexie.delete('FluentReadTranslationCache');
    const legacy = new Dexie('FluentReadTranslationCache');
    legacy.version(2).stores({ entries: '&key, createdAt, expiresAt, lastAccessedAt' });
    await legacy.table('entries').put(record('legacy', { byteSize: 73 }));
    legacy.close();
    await translationCacheDb.open();
    const scan = vi.spyOn(translationCacheDb.entries, 'each');
    await expect(translationCache.getStats(2_000)).resolves.toMatchObject({ bytes: 73, entries: 1 });
    await translationCache.set('new', 'value', 2_001);
    await translationCache.set('new', 'updated', 2_002);
    await expect(translationCache.getStats(2_003)).resolves.toMatchObject({ bytes: 83, entries: 2 });
    expect(scan).toHaveBeenCalledOnce();
  });

  it('shrinks the entry limit immediately and persists hot-read LRU across reopening the database', async () => {
    const items = Array.from({ length: 120 }, (_, index) => record(`limit-${index}`, {
      lastAccessedAt: 1_000 + index,
    }));
    await translationCacheDb.entries.bulkPut(items);
    await translationCache.get('limit-0', 62_000);
    await translationCache.get('limit-0', 123_000);
    // 真实重开同一个数据库，确认热读顺序已写入磁盘，后续淘汰不依赖进程内 Map。
    await vi.waitFor(async () => {
      await translationCacheDb.entries.get('limit-0').then((item) => expect(item?.lastAccessedAt).toBe(123_000));
    });
    translationCacheDb.close();
    await translationCacheDb.open();
    await translationCache.setLimits({ maxBytes: TRANSLATION_CACHE_MAX_BYTES, maxEntries: 100 }, 124_000);
    await expect(translationCacheDb.entries.count()).resolves.toBe(100);
    await expect(translationCacheDb.entries.get('limit-0')).resolves.toBeDefined();
    await expect(translationCacheDb.entries.get('limit-1')).resolves.toBeUndefined();
    await expect(translationCacheDb.entries.get('limit-20')).resolves.toBeUndefined();
    await expect(translationCacheDb.entries.get('limit-21')).resolves.toBeDefined();
  });

  it('enforces the byte limit independently and forgets evicted hot entries', async () => {
    const size = 220_000;
    for (let index = 0; index < 6; index += 1) {
      await translationCache.set(`large-${index}`, 'x'.repeat(size), 1_000 + index);
    }
    await translationCache.setLimits({ maxBytes: 1024 * 1024, maxEntries: 100 }, 2_000);
    await expect(translationCache.getStats(2_000)).resolves.toMatchObject({
      bytes: 4 * (size + 7), entries: 4, maxBytes: 1024 * 1024, maxEntries: 100,
    });
    await expect(translationCache.get('large-0', 2_001)).resolves.toBeNull();
    await expect(translationCache.get('large-1', 2_001)).resolves.toBeNull();
    await expect(translationCache.get('large-2', 2_001)).resolves.toHaveLength(size);
  });

  it('expires recent-but-invalid entries before evicting an older valid result', async () => {
    await translationCacheDb.entries.bulkPut(Array.from({ length: 100 }, (_, index) => (
      record(`expiry-${index}`, { lastAccessedAt: 1_000 + index,
        ...(index === 99 ? { expiresAt: 10_000 } : {}),
      })
    )));
    await translationCache.setLimits({ maxBytes: TRANSLATION_CACHE_MAX_BYTES, maxEntries: 100 }, 9_000);
    await translationCache.set('fresh', 'new', 10_000);
    await expect(translationCache.get('expiry-0', 10_001)).resolves.toBe('译文-expiry-0');
    await expect(translationCache.get('expiry-99', 10_001)).resolves.toBeNull();
    await expect(translationCache.getStats(10_001)).resolves.toMatchObject({ entries: 100 });
  });

  it('does not retain a newly written item in memory when its old timestamp makes it the eviction victim', async () => {
    await translationCacheDb.entries.bulkPut(Array.from({ length: 100 }, (_, index) => (
      record(`newer-${index}`, { lastAccessedAt: 10_000 + index })
    )));
    await translationCache.setLimits({ maxBytes: TRANSLATION_CACHE_MAX_BYTES, maxEntries: 100 }, 1_000);
    await expect(translationCache.set('older', 'clock moved backwards', 2_000)).resolves.toBe(false);
    await expect(translationCache.get('older', 3_000)).resolves.toBeNull();
    await expect(translationCache.getStats(3_000)).resolves.toMatchObject({ entries: 100 });
  });

  it('keeps aggregate counters consistent across concurrent writes and replacement', async () => {
    await Promise.all(Array.from({ length: 25 }, (_, index) => translationCache.set(`parallel-${index}`, '文本', 1_000)));
    await Promise.all(Array.from({ length: 10 }, (_, index) => translationCache.set(`parallel-${index}`, '新的文本', 1_001)));
    const records = await translationCacheDb.entries.toArray();
    await expect(translationCache.getStats(2_000)).resolves.toMatchObject({
      entries: 25, bytes: records.reduce((sum, item) => sum + item.byteSize, 0),
    });
  });

  it('updates counters when hot and cold reads remove expired entries', async () => {
    await translationCacheDb.entries.put(record('cold-expiration', { expiresAt: 2_000, byteSize: 27 }));
    await translationCache.set('hot-expiration', 'hot', 1_000);
    await expect(translationCache.get('cold-expiration', 2_001)).resolves.toBeNull();
    await expect(translationCache.getStats(2_001)).resolves.toMatchObject({ entries: 1, bytes: 17 });
    await expect(translationCache.get('hot-expiration', 1_000 + TRANSLATION_CACHE_TTL_MS)).resolves.toBeNull();
    await expect(translationCache.getStats(1_000 + TRANSLATION_CACHE_TTL_MS)).resolves.toMatchObject({ entries: 0, bytes: 0 });
  });

  it('reports storage management errors while reads and writes still degrade safely', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(translationCacheDb, 'transaction').mockRejectedValueOnce(new Error('stats blocked'));
    await expect(translationCache.getStats(1_000)).rejects.toThrow('stats blocked');
    vi.spyOn(translationCacheDb, 'transaction').mockRejectedValueOnce(new Error('limit cleanup blocked'));
    await expect(translationCache.setLimits({ maxBytes: 1024 * 1024, maxEntries: 100 }, 1_000))
      .rejects.toThrow('limit cleanup blocked');
    await expect(translationCache.getStats(1_000)).resolves.toMatchObject({ maxBytes: 1024 * 1024, maxEntries: 100 });
    await translationCache.set('hot-failure', 'valid', 1_000);
    vi.spyOn(translationCacheDb, 'transaction').mockRejectedValueOnce(new Error('expiration blocked'));
    await expect(translationCache.get('hot-failure', 1_000 + TRANSLATION_CACHE_TTL_MS)).resolves.toBeNull();
    await vi.waitFor(() => expect(console.warn).toHaveBeenCalledWith(
      '[FluentRead] translation cache read failed:', expect.objectContaining({ message: 'expiration blocked' }),
    ));
  });

  it('prevents delayed expiration work from mutating a new clear epoch', async () => {
    await translationCache.set('expired-race', 'old', 1_000);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(translationCacheDb, 'transaction').mockImplementationOnce((async (...args: unknown[]) => {
      await gate;
      return (args.at(-1) as () => unknown)();
    }) as never);
    await expect(translationCache.get('expired-race', 1_000 + TRANSLATION_CACHE_TTL_MS)).resolves.toBeNull();
    await translationCache.clear();
    await translationCache.set('expired-race', 'replacement', 2_000 + TRANSLATION_CACHE_TTL_MS);
    release();
    await expect(translationCache.getStats(2_001 + TRANSLATION_CACHE_TTL_MS)).resolves.toMatchObject({ entries: 1 });
    await expect(translationCache.get('expired-race', 2_001 + TRANSLATION_CACHE_TTL_MS)).resolves.toBe('replacement');
  });

  it.each(['missing', 'replaced'])('does not delete an expired key that became %s before deletion', async (state) => {
    await translationCache.set('expiry-write-race', 'old', 1_000);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const finish = new Promise<void>((resolve, reject) => {
      vi.spyOn(translationCacheDb, 'transaction').mockImplementationOnce((async (...args: unknown[]) => {
        await gate;
        try { await (args.at(-1) as () => unknown)(); resolve(); } catch (error) { reject(error); }
      }) as never);
    });
    await expect(translationCache.get('expiry-write-race', 1_000 + TRANSLATION_CACHE_TTL_MS)).resolves.toBeNull();
    if (state === 'missing') {
      await translationCacheDb.entries.delete('expiry-write-race');
      await translationCacheDb.totals.clear();
    } else {
      await translationCache.set('expiry-write-race', 'replacement', 1_001 + TRANSLATION_CACHE_TTL_MS);
    }
    release();
    await finish;
    await expect(translationCache.get('expiry-write-race', 1_002 + TRANSLATION_CACHE_TTL_MS))
      .resolves.toBe(state === 'missing' ? null : 'replacement');
  });

  it('uses the current time by default for limits, statistics, and cleanup', async () => {
    const time = vi.spyOn(Date, 'now').mockReturnValue(50_000);
    await translationCache.set('default-management', 'value');
    await translationCache.setLimits({ maxBytes: 1024 * 1024, maxEntries: 100 });
    await expect(translationCache.getStats()).resolves.toMatchObject({ entries: 1 });
    time.mockReturnValue(50_000 + TRANSLATION_CACHE_TTL_MS);
    await translationCache.cleanup();
    await expect(translationCache.getStats()).resolves.toMatchObject({ bytes: 0, entries: 0 });
  });
});


describe('translation cache delayed operation races', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await resetCache();
  });

  it('does not repopulate an evicted record from a delayed cold read', async () => {
    const victim = record('victim', { lastAccessedAt: 500 });
    await translationCacheDb.entries.bulkPut([victim, ...Array.from({ length: 100 }, (_, index) => (
      record(`keep-${index}`, { lastAccessedAt: 1_000 + index })
    ))]);
    let resolveRead!: (value: TranslationCacheRecord) => void;
    vi.spyOn(translationCacheDb.entries, 'get').mockReturnValueOnce(new Promise<TranslationCacheRecord>((resolve) => {
      resolveRead = resolve;
    }) as never);
    const pending = translationCache.get('victim', 2_000);
    await translationCache.setLimits({ maxBytes: TRANSLATION_CACHE_MAX_BYTES, maxEntries: 100 }, 2_000);
    resolveRead(victim);
    await expect(pending).resolves.toBeNull();
    await expect(translationCache.get('victim', 2_001)).resolves.toBeNull();
  });

  it('keeps batch cold hits that land after an unrelated write', async () => {
    await translationCacheDb.entries.bulkPut([record('batch-a'), record('batch-b')]);
    let resolveRead!: (value: (TranslationCacheRecord | undefined)[]) => void;
    vi.spyOn(translationCacheDb.entries, 'bulkGet').mockReturnValueOnce(new Promise((resolve) => {
      resolveRead = resolve;
    }) as never);
    const pending = translationCache.getMany(['batch-a', 'batch-b', 'missing'], 62_000);
    await translationCache.set('unrelated', 'value', 62_000);
    resolveRead([record('batch-a'), record('batch-b'), undefined]);
    await expect(pending).resolves.toEqual([record('batch-a').translation, record('batch-b').translation, null]);
    await translationCache.getStats(62_000);
    await expect(translationCacheDb.entries.get('batch-a')).resolves.toMatchObject({ lastAccessedAt: 62_000 });
  });

  it.each(['evicted', 'replaced', 'cleared'])('does not revive a committed write whose return is delayed until it is %s', async (state) => {
    await translationCacheDb.entries.bulkPut(Array.from({ length: 99 }, (_, index) => (
      record(`keep-${index}`, { lastAccessedAt: 2_000 + index })
    )));
    await translationCache.setLimits({ maxBytes: TRANSLATION_CACHE_MAX_BYTES, maxEntries: 100 }, 1_000);
    const actualTransaction = translationCacheDb.transaction.bind(translationCacheDb);
    let release!: () => void;
    let signalCommitted!: () => void;
    const committed = new Promise<void>((resolve) => { signalCommitted = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(translationCacheDb, 'transaction').mockImplementationOnce((async (...args: unknown[]) => {
      const result = await (actualTransaction as (...params: unknown[]) => Promise<unknown>)(...args);
      signalCommitted();
      await gate;
      return result;
    }) as never);
    const oldWrite = translationCache.set('delayed-write', 'old', 1_000);
    await committed;
    if (state === 'evicted') await translationCache.set('newest', 'new', 3_000);
    if (state === 'replaced') await translationCache.set('delayed-write', 'replacement', 3_000);
    if (state === 'cleared') await translationCache.clear();
    release();
    await expect(oldWrite).resolves.toBe(false);
    await expect(translationCache.get('delayed-write', 3_001)).resolves.toBe(state === 'replaced' ? 'replacement' : null);
  });

  it('keeps persistent LRU time monotonic when touches arrive out of order', async () => {
    await translationCache.set('touch-order', 'value', 1_000);
    await expect(translationCache.get('touch-order', 66_000)).resolves.toBe('value');
    await expect(translationCache.get('touch-order', 65_000)).resolves.toBe('value');
    await vi.waitFor(async () => {
      await expect(translationCacheDb.entries.get('touch-order')).resolves.toMatchObject({ lastAccessedAt: 66_000 });
    });

    // 库内已有更晚的访问时间（例如其他写入路径）时，迟到的旧访问不能回拨。
    const stored = await translationCacheDb.entries.get('touch-order');
    await translationCacheDb.entries.put({ ...stored!, lastAccessedAt: 200_000 });
    await expect(translationCache.get('touch-order', 130_000)).resolves.toBe('value');
    const bulkPut = vi.spyOn(translationCacheDb.entries, 'bulkPut');
    await translationCache.getStats(130_000);
    expect(bulkPut).not.toHaveBeenCalled();
    await expect(translationCacheDb.entries.get('touch-order')).resolves.toMatchObject({ lastAccessedAt: 200_000 });
  });

  it('drops an old hot value when a replacement returns after an unrelated write changed the revision', async () => {
    await translationCache.set('hot-replacement', 'old', 1_000);
    const actualTransaction = translationCacheDb.transaction.bind(translationCacheDb);
    let release!: () => void;
    let signalCommitted!: () => void;
    const committed = new Promise<void>((resolve) => { signalCommitted = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(translationCacheDb, 'transaction').mockImplementationOnce((async (...args: unknown[]) => {
      const result = await (actualTransaction as (...params: unknown[]) => Promise<unknown>)(...args);
      signalCommitted();
      await gate;
      return result;
    }) as never);
    const replacement = translationCache.set('hot-replacement', 'new', 2_000);
    await committed;
    await translationCache.set('unrelated-key', 'other', 3_000);
    release();
    await expect(replacement).resolves.toBe(false);
    await expect(translationCache.get('hot-replacement', 3_001)).resolves.toBe('new');
  });

  it.each(['clear', 'replacement'])('ignores an old touch after %s creates a new record at the same key', async (state) => {
    await translationCache.set('touch-generation', 'old', 1_000);
    await translationCache.get('touch-generation', 9_000);
    if (state === 'clear') await translationCache.clear();
    await translationCache.set('touch-generation', 'replacement', 2_000);
    await new Promise((resolve) => setTimeout(resolve, 80));
    await expect(translationCacheDb.entries.get('touch-generation')).resolves.toMatchObject({
      translation: 'replacement', lastAccessedAt: 2_000,
    });
  });

  it('does not rewrite a record replaced before the batched touch commits', async () => {
    await translationCache.set('touch-replaced-directly', 'old', 1_000);
    await translationCache.get('touch-replaced-directly', 9_000);
    // 其他数据库写入绕过本实例的写入路径替换同 key 记录，待写回的访问时间属于旧记录。
    await translationCacheDb.entries.put(record('touch-replaced-directly', { createdAt: 3_000, lastAccessedAt: 3_000 }));
    await translationCache.getStats(3_000);
    await expect(translationCacheDb.entries.get('touch-replaced-directly')).resolves.toMatchObject({
      createdAt: 3_000, lastAccessedAt: 3_000,
    });
  });

  it('does not resurrect a record deleted before the batched touch commits', async () => {
    await translationCache.set('touch-deleted', 'old', 1_000);
    await translationCache.get('touch-deleted', 9_000);
    await translationCacheDb.entries.delete('touch-deleted');
    await translationCache.getStats(9_000);
    await expect(translationCacheDb.entries.get('touch-deleted')).resolves.toBeUndefined();
  });

  it('drops a batched touch whose flush races with clear', async () => {
    await translationCache.set('touch-clear-race', 'old', 1_000);
    const actualBulkGet = translationCacheDb.entries.bulkGet.bind(translationCacheDb.entries);
    let clearing: Promise<void> | undefined;
    vi.spyOn(translationCacheDb.entries, 'bulkGet').mockImplementationOnce((async (keys: string[]) => {
      const records = await actualBulkGet(keys);
      // 在事务区域外发起清理，模拟设置页的独立清理请求在批量写回途中到达。
      clearing = Dexie.ignoreTransaction(() => translationCache.clear());
      return records;
    }) as never);
    await translationCache.get('touch-clear-race', 69_000);
    await vi.waitFor(() => expect(clearing).toBeDefined());
    await clearing;
    await expect(translationCacheDb.entries.count()).resolves.toBe(0);
  });
});

describe('translation cache definite oversize rejection', () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await resetCache();
  });

  it.each([
    ['ordinary key', `v3:${'a'.repeat(64)}`],
    ['large key', 'k'.repeat(TRANSLATION_CACHE_MAX_ENTRY_BYTES - 1)],
  ])('counts an exact-limit %s without TextEncoder.encode allocation and rejects MAX+1 replacement', async (_label, key) => {
    const value = 'x'.repeat(TRANSLATION_CACHE_MAX_ENTRY_BYTES - key.length);
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');

    await expect(translationCache.set(key, value, 1_000)).resolves.toBe(true);
    expect(encode).not.toHaveBeenCalled();
    const before = await translationCacheDb.entries.get(key);
    expect(before).toMatchObject({translation: value, byteSize: TRANSLATION_CACHE_MAX_ENTRY_BYTES});

    await expect(translationCache.set(key, `${value}x`, 2_000)).resolves.toBe(false);
    await expect(translationCacheDb.entries.get(key)).resolves.toEqual(before);
    await expect(translationCache.getStats(2_000)).resolves.toMatchObject({
      bytes: TRANSLATION_CACHE_MAX_ENTRY_BYTES, entries: 1,
    });
    expect(encode).not.toHaveBeenCalled();
  });

  it.each([
    ['Chinese', '中', 3],
    ['lone high surrogate', '\ud800', 3],
    ['lone low surrogate', '\udc00', 3],
    ['valid surrogate pair', '\ud83d\ude42', 4],
  ] as const)('keeps exact UTF-8 byte accounting for %s without TextEncoder.encode allocation', async (_label, unit, unitBytes) => {
    const key = `v3:${'a'.repeat(64)}`;
    const value = unit.repeat(Math.floor((TRANSLATION_CACHE_MAX_ENTRY_BYTES - key.length) / unitBytes) + 1);
    expect(key.length + value.length).toBeLessThan(TRANSLATION_CACHE_MAX_ENTRY_BYTES);
    expect(new TextEncoder().encode(key).byteLength + new TextEncoder().encode(value).byteLength)
      .toBeGreaterThan(TRANSLATION_CACHE_MAX_ENTRY_BYTES);
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');

    await expect(translationCache.set(key, value, 1_000)).resolves.toBe(false);
    await expect(translationCacheDb.entries.count()).resolves.toBe(0);
    await expect(translationCache.getStats(1_000)).resolves.toMatchObject({bytes: 0, entries: 0});
    expect(encode).not.toHaveBeenCalled();
  });

  it('keeps exact UTF-8 byte limit when TextEncoder is unavailable', async () => {
    vi.stubGlobal('TextEncoder', undefined);
    const key = 'f';
    const value = 'x'.repeat(TRANSLATION_CACHE_MAX_ENTRY_BYTES - key.length);

    await expect(translationCache.set(key, value, 1_000)).resolves.toBe(true);
    const before = await translationCacheDb.entries.get(key);
    expect(before?.byteSize).toBe(TRANSLATION_CACHE_MAX_ENTRY_BYTES);
    await expect(translationCache.set(key, `${value}x`, 2_000)).resolves.toBe(false);
    await expect(translationCacheDb.entries.get(key)).resolves.toEqual(before);
    await expect(translationCache.getStats(2_000)).resolves.toMatchObject({
      bytes: TRANSLATION_CACHE_MAX_ENTRY_BYTES, entries: 1,
    });
  });

  it('keeps the existing row, hot value and pending touch until its original flush after an oversized replacement', async () => {
    const key = 'pending-oversize';
    await expect(translationCache.set(key, 'old value', 1_000)).resolves.toBe(true);
    const before = await translationCacheDb.entries.get(key);
    const totals = await translationCacheDb.totals.get('totals');
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    try {
      const get = vi.spyOn(translationCacheDb.entries, 'get');
      const transaction = vi.spyOn(translationCacheDb, 'transaction');
      const bulkPut = vi.spyOn(translationCacheDb.entries, 'bulkPut');
      const encode = vi.spyOn(TextEncoder.prototype, 'encode');
      await expect(translationCache.get(key, 62_000)).resolves.toBe('old value');
      expect(get).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(1);

      await expect(translationCache.set(key,
        'x'.repeat(TRANSLATION_CACHE_MAX_ENTRY_BYTES - key.length + 1),
        1_000 + TRANSLATION_CACHE_TTL_MS + 1)).resolves.toBe(false);
      expect(transaction).not.toHaveBeenCalled();
      await expect(translationCache.get(key, 62_000)).resolves.toBe('old value');
      expect(get).not.toHaveBeenCalled();
      await expect(translationCacheDb.entries.get(key)).resolves.toEqual(before);
      await expect(translationCacheDb.totals.get('totals')).resolves.toEqual(totals);
      expect(vi.getTimerCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(TRANSLATION_CACHE_TOUCH_FLUSH_MS - 1);
      expect(bulkPut).not.toHaveBeenCalled();
      await expect(translationCacheDb.entries.get(key)).resolves.toEqual(before);
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(async () => {
        await expect(translationCacheDb.entries.get(key)).resolves.toEqual({...before, lastAccessedAt: 62_000});
      });
      expect(bulkPut).toHaveBeenCalledOnce();
      await expect(translationCacheDb.totals.get('totals')).resolves.toEqual(totals);
      expect(vi.getTimerCount()).toBe(0);
      expect(encode).not.toHaveBeenCalled();
    } finally {
      try {
        await translationCache.clear();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it('retains non-string coercion and original coercion error identity without TextEncoder.encode', async () => {
    const convert = vi.fn(() => 'x'.repeat(TRANSLATION_CACHE_MAX_ENTRY_BYTES));
    const value = {toString: convert} as unknown as string;
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    await expect(translationCache.set('coercion', value, 1_000)).resolves.toBe(false);
    expect(convert).toHaveBeenCalledOnce();
    expect(encode).not.toHaveBeenCalled();

    const failure = new Error('coercion failed');
    const fail = vi.fn(() => {throw failure;});
    await expect(translationCache.set({toString: fail} as unknown as string, 'value', 1_000)).rejects.toBe(failure);
    expect(fail).toHaveBeenCalledOnce();
    expect(encode).not.toHaveBeenCalled();
    await expect(translationCacheDb.entries.count()).resolves.toBe(0);
  });

  it('rejects oversized entries and measures exact 2-byte UTF-8 units without TextEncoder.encode', async () => {
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    const key = 'latin-2b';
    const latin = 'é'.repeat(16);
    await expect(translationCache.set(key, latin, 1_000)).resolves.toBe(true);
    await expect(translationCacheDb.entries.get(key)).resolves.toMatchObject({byteSize: key.length + latin.length * 2});
    await expect(translationCache.set('oversized', 'x'.repeat(TRANSLATION_CACHE_MAX_ENTRY_BYTES), 1_000)).resolves.toBe(false);
    expect(encode).not.toHaveBeenCalled();
  });

  it('throttles redundant expired scans on burst writes under capacity and coalesces startup cleanup', async () => {
    await translationCache.setLimits({maxBytes: TRANSLATION_CACHE_MAX_BYTES, maxEntries: 100}, 10_000);
    const whereSpy = vi.spyOn(translationCacheDb.entries, 'where');

    // 启动紧邻的 cleanup 在 2 秒内与 setLimits 合并，不重复扫库。
    await translationCache.cleanup(10_500);
    expect(whereSpy).not.toHaveBeenCalled();

    // 容量内 60 秒窗口内的连续单条与批量写入跳过重复过期全扫。
    await expect(translationCache.set('burst-1', '译文1', 11_000)).resolves.toBe(true);
    await expect(translationCache.setMany([
      {key: 'burst-2', value: '译文2'},
      {key: 'burst-3', value: '译文3'},
    ], 11_500)).resolves.toBe(2);
    expect(whereSpy).not.toHaveBeenCalled();

    // 超过 60 秒或超过 2 秒维护合并窗后恢复扫描与清理。
    await expect(translationCache.set('after-window', '译文4', 80_000)).resolves.toBe(true);
    expect(whereSpy).toHaveBeenCalledTimes(1);
    await translationCache.cleanup(90_000);
    expect(whereSpy).toHaveBeenCalledTimes(2);
  });

  it('canonicalizes empty objects, reuses key shapes/memoized hashes, and evicts cleanly beyond capacity', () => {
    expect(canonicalize({})).toBe('{}');
    expect(canonicalize({a: 1, b: 2})).toBe('{"a":1,"b":2}');
    expect(canonicalize({a: 3, b: 4})).toBe('{"a":3,"b":4}');
    expect(canonicalize({c: 5})).toBe('{"c":5}');
    expect(canonicalize({d: 6})).toBe('{"d":6}');
    expect(canonicalize({e: 7})).toBe('{"e":7}');
    expect(canonicalize({f: 8})).toBe('{"f":8}');
    expect(canonicalize({a: 6, b: 7})).toBe('{"a":6,"b":7}');
    expect(canonicalize({a: 'line\n"quoted"'})).toBe('{"a":"line\\n\\"quoted\\""}');
    for (let i = 0; i < 270; i += 1) {
      expect(canonicalize({[`k_${i}`]: i, a: true})).toBe(`{"a":true,"k_${i}":${i}}`);
    }
    const repeated = buildTranslationCacheKey({text: 'same-item', to: 'zh-CN'});
    expect(buildTranslationCacheKey({text: 'same-item', to: 'zh-CN'})).toBe(repeated);
    // 超长 payload（> 2048 字符）不进入键备忘录，仍生成精确 SHA-256 键
    const hugeKey = buildTranslationCacheKey({text: 'x'.repeat(2100), to: 'zh-CN'});
    expect(hugeKey).toMatch(/^v3:[0-9a-f]{64}$/);
    expect(buildTranslationCacheKey({text: 'x'.repeat(2100), to: 'zh-CN'})).toBe(hugeKey);
    for (let i = 0; i < 520; i += 1) {
      expect(buildTranslationCacheKey({text: `memo-${i}`, to: 'zh-CN'})).toMatch(/^v3:[0-9a-f]{64}$/);
    }
  });

  it('awaits an in-flight timer-triggered touch flush before maintenance reads persisted LRU order', async () => {
    await translationCache.set('in-flight-touch', '译文', 1_000);
    const actualBulkGet = translationCacheDb.entries.bulkGet.bind(translationCacheDb.entries);
    let releaseFlush!: () => void;
    let flushEntered!: () => void;
    const flushStarted = new Promise<void>((resolve) => {flushEntered = resolve;});
    const flushGate = new Promise<void>((resolve) => {releaseFlush = resolve;});
    vi.spyOn(translationCacheDb.entries, 'bulkGet').mockImplementationOnce((async (keys: string[]) => {
      flushEntered();
      await flushGate;
      return actualBulkGet(keys);
    }) as never);

    await translationCache.get('in-flight-touch', 69_000);
    await flushStarted;
    // 在首次 flush 仍阻塞在 bulkGet 期间再次命中缓存，会产生新的待刷 touch 与 timer；
    // getStats 必须把两轮 touch 全部刷完后再返回。
    await translationCache.get('in-flight-touch', 130_500);
    let statsResolved = false;
    const statsPromise = translationCache.getStats(130_500).then((stats) => {
      statsResolved = true;
      return stats;
    });
    await Promise.resolve();
    expect(statsResolved).toBe(false);
    releaseFlush();
    await statsPromise;
    await expect(translationCacheDb.entries.get('in-flight-touch')).resolves.toMatchObject({lastAccessedAt: 130_500});
  });

  it('chains deferred writes and timer overlaps arriving during a slow IDB write flush without stalling', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    try {
      const actualTransaction = translationCacheDb.transaction.bind(translationCacheDb);
      let releaseFirst!: () => void;
      let firstEntered!: () => void;
      const firstStarted = new Promise<void>((resolve) => {firstEntered = resolve;});
      const firstGate = new Promise<void>((resolve) => {releaseFirst = resolve;});
      vi.spyOn(translationCacheDb, 'transaction').mockImplementationOnce((async (...args: unknown[]) => {
        firstEntered();
        await firstGate;
        return (actualTransaction as (...a: unknown[]) => Promise<unknown>)(...args);
      }) as never);

      const p1 = translationCache.setDeferred('slow-1', '译文1', 1_000);
      await vi.advanceTimersByTimeAsync(120);
      await firstStarted;

      // 首轮写入阻塞超过 120ms：追加单条写并让新定时器在首轮未结束时到期
      const p2 = translationCache.setDeferred('slow-2', '译文2', 2_000);
      await vi.advanceTimersByTimeAsync(120);
      expect(vi.getTimerCount()).toBe(0);

      // 阻塞期间再积累至 >=64 条并挂起定时器，首轮 finally 必须立即清定时器并续排全部积压
      const burst = Array.from({length: 64}, (_, i) => ({key: `slow-burst-${i}`, value: `b-${i}`}));
      const p3 = translationCache.setManyDeferred(burst, 3_000);

      releaseFirst();
      await expect(p1).resolves.toBe(true);
      await expect(p2).resolves.toBe(true);
      await expect(p3).resolves.toBe(true);
      await expect(translationCacheDb.entries.get('slow-1')).resolves.toMatchObject({translation: '译文1'});
      await expect(translationCacheDb.entries.get('slow-2')).resolves.toMatchObject({translation: '译文2'});
      await expect(translationCacheDb.entries.get('slow-burst-63')).resolves.toMatchObject({translation: 'b-63'});
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await translationCache.clear();
      vi.useRealTimers();
    }
  });

  it('chains a deferred write arriving while an in-flight flush is active with an armed timer', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    try {
      const actualBulkGet = translationCacheDb.entries.bulkGet.bind(translationCacheDb.entries);
      let releaseFirst!: () => void;
      let firstEntered!: () => void;
      const firstStarted = new Promise<void>((resolve) => {firstEntered = resolve;});
      const firstGate = new Promise<void>((resolve) => {releaseFirst = resolve;});
      vi.spyOn(translationCacheDb.entries, 'bulkGet').mockImplementationOnce((async (keys: string[]) => {
        firstEntered();
        await firstGate;
        return actualBulkGet(keys);
      }) as never);

      const p1 = translationCache.setDeferred('armed-1', '译文1', 1_000);
      await vi.advanceTimersByTimeAsync(120);
      await firstStarted;

      const p2 = translationCache.setDeferred('armed-2', '译文2', 2_000);
      expect(vi.getTimerCount()).toBe(1);
      releaseFirst();
      await expect(p1).resolves.toBe(true);
      await expect(p2).resolves.toBe(true);
      await expect(translationCacheDb.entries.get('armed-2')).resolves.toMatchObject({translation: '译文2'});
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await translationCache.clear();
      vi.useRealTimers();
    }
  });

  it('serializes overlapping timer-triggered touch flushes instead of overwriting inFlightTouchFlush', async () => {
    await translationCache.set('overlap-touch', '译文', 1_000);
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    try {
      const actualTransaction = translationCacheDb.transaction.bind(translationCacheDb);
      let releaseFirst!: () => void;
      let firstEntered!: () => void;
      const firstStarted = new Promise<void>((resolve) => {firstEntered = resolve;});
      const firstGate = new Promise<void>((resolve) => {releaseFirst = resolve;});
      vi.spyOn(translationCacheDb, 'transaction').mockImplementationOnce((async (...args: unknown[]) => {
        firstEntered();
        await firstGate;
        return (actualTransaction as (...a: unknown[]) => Promise<unknown>)(...args);
      }) as never);

      await translationCache.get('overlap-touch', 69_000);
      await vi.advanceTimersByTimeAsync(TRANSLATION_CACHE_TOUCH_FLUSH_MS);
      await firstStarted;

      // 首轮仍在进行时再次触发 touch，并推进定时器让回调到期（不得并发启动第二事务覆盖引用）
      await translationCache.get('overlap-touch', 135_000);
      await vi.advanceTimersByTimeAsync(TRANSLATION_CACHE_TOUCH_FLUSH_MS);

      // 再次命中保留一个活跃 timer，验证 finally 会清理该 timer 并立即链式刷盘
      await translationCache.get('overlap-touch', 200_000);
      expect(vi.getTimerCount()).toBe(1);

      releaseFirst();
      await vi.waitFor(async () => {
        await expect(translationCacheDb.entries.get('overlap-touch')).resolves.toMatchObject({lastAccessedAt: 200_000});
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await translationCache.clear();
      vi.useRealTimers();
    }
  });

  it('serves pendingWrites on get/getMany after L1 eviction, skips expired pending writes, and backs off on write failure', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const targetKey = 'pending-evicted';
      const expiredKey = 'pending-expired';
      // 写入目标条目后灌入超过 L1 4MB 上限的缓冲，使其被 L1 驱逐但仍在 pendingWrites 中
      const pTarget = translationCache.setDeferred(targetKey, '待落盘译文', 1_000);
      const pExpired = translationCache.setDeferred(expiredKey, '已过期译文', 1_000);
      const largeValue = 'x'.repeat(200_000);
      const fillers: Promise<boolean>[] = [];
      for (let i = 0; i < 24; i += 1) {
        fillers.push(translationCache.setDeferred(`fill-${i}`, largeValue, 1_000));
      }

      // L1 已被驱逐，仍应从 pendingWrites 命中（非 expired），且过期条目返回 null 并清除
      await expect(translationCache.get(targetKey, 1_001)).resolves.toBe('待落盘译文');
      await expect(translationCache.getMany([targetKey, expiredKey], 1_001)).resolves.toEqual(['待落盘译文', '已过期译文']);
      await expect(translationCache.get(expiredKey, 1_000 + TRANSLATION_CACHE_TTL_MS)).resolves.toBeNull();
      await expect(translationCache.getMany([expiredKey], 1_000 + TRANSLATION_CACHE_TTL_MS)).resolves.toEqual([null]);

      // 模拟 IDB 持续失败时，新写入不会触发无限紧循环，而是走退避定时器
      const txSpy = vi.spyOn(translationCacheDb, 'transaction').mockRejectedValue(new Error('disk full'));
      try {
        await vi.advanceTimersByTimeAsync(120);
        await Promise.all([pTarget, pExpired, ...fillers]);
        const callsAfterFirstFail = txSpy.mock.calls.length;
        const pBurst = Array.from({length: 64}, (_, i) => translationCache.setDeferred(`burst-${i}`, 'v', 2_000));
        expect(txSpy.mock.calls.length).toBe(callsAfterFirstFail);
        await vi.advanceTimersByTimeAsync(120);
        await Promise.all(pBurst);
        expect(txSpy.mock.calls.length).toBe(callsAfterFirstFail + 1);
        expect(warnSpy).toHaveBeenCalled();
      } finally {
        txSpy.mockRestore();
      }
    } finally {
      warnSpy.mockRestore();
      await translationCache.clear();
      vi.useRealTimers();
    }
  });

  it('[P3-01] skips retry backoff when drainWriteBuffer exits due to clear() and covers retry timer/pending expiration branches', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      // 1. [P3-01] clear() mid-flush does NOT bump writeRetryDelayMs backoff
      const origTx = translationCacheDb.transaction.bind(translationCacheDb);
      let releaseClearRace!: () => void;
      let clearRaceEntered!: () => void;
      const clearRaceStarted = new Promise<void>((resolve) => { clearRaceEntered = resolve; });
      const clearRaceGate = new Promise<void>((resolve) => { releaseClearRace = resolve; });
      vi.spyOn(translationCacheDb, 'transaction').mockImplementationOnce((async (...args: unknown[]) => {
        clearRaceEntered();
        await clearRaceGate;
        const scope = args.at(-1) as () => unknown;
        return scope();
      }) as never);
      const pBeforeClear = translationCache.setDeferred('before-clear', '旧', 1_000);
      await vi.advanceTimersByTimeAsync(120);
      await clearRaceStarted;
      const clearPromise = translationCache.clear();
      releaseClearRace();
      await Promise.all([pBeforeClear, clearPromise]);
      // Next deferred 64-entry batch should flush IMMEDIATELY (no backoff delay!)
      const immediatelyFlushed = translationCache.setManyDeferred(
        Array.from({length: 64}, (_, i) => ({key: `post-clear-${i}`, value: `新-${i}`})),
        2_000,
      );
      await expect(immediatelyFlushed).resolves.toBe(true);
      await expect(translationCacheDb.entries.get('post-clear-63')).resolves.toMatchObject({translation: '新-63'});

      // 2. Retry backoff timer callback when write fails and more pendingWrites arrive
      let failOnce = true;
      vi.spyOn(translationCacheDb, 'transaction').mockImplementation((async (...args: unknown[]) => {
        if (failOnce) {
          failOnce = false;
          throw new Error('transient disk error');
        }
        return (origTx as (...a: unknown[]) => Promise<unknown>)(...args);
      }) as never);
      const pRetry1 = translationCache.setDeferred('retry-1', '值1', 3_000);
      await vi.advanceTimersByTimeAsync(120);
      // Queue another item while retry timer is armed? Force failure with concurrent write in flight:
      await expect(pRetry1).resolves.toBe(false);
      // Second batch succeeds right after retry backoff elapses
      const pRetry2 = translationCache.setDeferred('retry-2', '值2', 3_001);
      await vi.advanceTimersByTimeAsync(500);
      await expect(pRetry2).resolves.toBe(true);
      await expect(translationCacheDb.entries.get('retry-2')).resolves.toMatchObject({translation: '值2'});

      // 3. Failure while pendingWrites is non-empty arms retry timer inside drainWriteBuffer.finally (lines 538-541)
      let failDrain = true;
      let releaseFailDrain!: () => void;
      let failDrainEntered!: () => void;
      const failDrainStarted = new Promise<void>((resolve) => { failDrainEntered = resolve; });
      const failDrainGate = new Promise<void>((resolve) => { releaseFailDrain = resolve; });
      vi.spyOn(translationCacheDb, 'transaction').mockImplementation((async (...args: unknown[]) => {
        if (failDrain) {
          failDrain = false;
          failDrainEntered();
          await failDrainGate;
          throw new Error('mid-drain failure');
        }
        return (origTx as (...a: unknown[]) => Promise<unknown>)(...args);
      }) as never);
      const pFail = translationCache.setDeferred('fail-drain-1', '败', 4_000);
      await vi.advanceTimersByTimeAsync(120);
      await failDrainStarted;
      const pQueued = translationCache.setDeferred('fail-drain-2', '续', 4_001);
      releaseFailDrain();
      await expect(pFail).resolves.toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      await expect(pQueued).resolves.toBe(true);
      await expect(translationCacheDb.entries.get('fail-drain-2')).resolves.toMatchObject({translation: '续'});

      // 4. Expired record still in pendingWrites (evicted from L1) deletes from pendingWrites on get() (cache.ts:653 true)
      const pendingOnlyExpired = 'pending-only-evicted-expired';
      const pPendingOnly = translationCache.setDeferred(pendingOnlyExpired, '待删', 1_000);
      const pEvict = Array.from({length: 24}, (_, i) => translationCache.setDeferred(`ev-fill-${i}`, 'z'.repeat(200_000), 1_000));
      await expect(translationCache.get(pendingOnlyExpired, 1_000 + TRANSLATION_CACHE_TTL_MS)).resolves.toBeNull();
      await vi.advanceTimersByTimeAsync(120);
      await Promise.all([pPendingOnly, ...pEvict]);

      // 5. Expired record still in inFlightWrites (already removed from pendingWrites) returns null on get() and getMany()
      let releaseInFlight!: () => void;
      let inFlightEntered!: () => void;
      const inFlightStarted = new Promise<void>((resolve) => { inFlightEntered = resolve; });
      const inFlightGate = new Promise<void>((resolve) => { releaseInFlight = resolve; });
      vi.spyOn(translationCacheDb, 'transaction').mockImplementationOnce((async (...args: unknown[]) => {
        inFlightEntered();
        await inFlightGate;
        return (origTx as (...a: unknown[]) => Promise<unknown>)(...args);
      }) as never);
      const inflightKey = 'inflight-evicted-expired';
      const pInFlight = translationCache.setDeferred(inflightKey, '旧值', 1_000);
      // Push >4MB so inflightKey is evicted from L1 before drain starts
      const fillerBig = 'y'.repeat(200_000);
      const pFill = Array.from({length: 24}, (_, i) => translationCache.setDeferred(`inf-fill-${i}`, fillerBig, 1_000));
      await vi.advanceTimersByTimeAsync(120);
      await inFlightStarted;
      // Now inflightKey is in inFlightWrites (NOT pendingWrites) and NOT in L1!
      await expect(translationCache.get(inflightKey, 1_000 + TRANSLATION_CACHE_TTL_MS)).resolves.toBeNull();
      await expect(translationCache.getMany([inflightKey], 1_000 + TRANSLATION_CACHE_TTL_MS)).resolves.toEqual([null]);
      releaseInFlight();
      await Promise.all([pInFlight, ...pFill]);
    } finally {
      warnSpy.mockRestore();
      vi.restoreAllMocks();
      await translationCache.clear();
      vi.useRealTimers();
    }
  });

  it('enforces 30-day hard TTL, legacy totals rebuild, symmetric quota protection, and atomic clear for video scope', async () => {
    await resetCache();
    try {
      // 1. Legacy v3 totals row missing videoBytes/videoEntries rebuilds cleanly without wiping entries
      await translationCacheDb.entries.put(record('legacy-web', {createdAt: 1_000, lastAccessedAt: 1_000}));
      await translationCacheDb.entries.put({
        ...record('legacy-video', {createdAt: 1_000, lastAccessedAt: 1_000}),
        expiresAt: 1_000 + TRANSLATION_CACHE_VIDEO_TTL_MS,
        scope: 'video',
      });
      await translationCacheDb.totals.put({id: 'totals', bytes: 1, entries: 1} as never);
      await expect(translationCache.get('legacy-video', 1_000 + TRANSLATION_CACHE_TTL_MS + 10_000)).resolves.toBe('译文-legacy-video');
      await expect(translationCache.get('legacy-web', 1_000 + TRANSLATION_CACHE_TTL_MS + 10_000)).resolves.toBeNull();
      // 30-day hard TTL expires video record
      await expect(translationCache.get('legacy-video', 1_000 + TRANSLATION_CACHE_VIDEO_TTL_MS)).resolves.toBeNull();
      await translationCache.clear();

      // 2. setMany with single video record preserves video scope, and multi-record setMany/setDeferred/setManyDeferred preserve scope
      expect(await translationCache.setMany([{key: 'v-single', value: '单视频', scope: 'video'}], 10_000)).toBe(1);
      await expect(translationCacheDb.entries.get('v-single')).resolves.toMatchObject({
        scope: 'video',
        expiresAt: 10_000 + TRANSLATION_CACHE_VIDEO_TTL_MS,
      });
      expect(await translationCache.setMany([
        {key: 'v-m1', value: '视频一', scope: 'video'},
        {key: 'w-m1', value: '网页一'},
      ], 10_000)).toBe(2);
      // Overwrite web -> video and video -> web keeps totals exact
      expect(await translationCache.set('w-m1', '变视频', 11_000, {scope: 'video'})).toBe(true);
      expect(await translationCache.set('v-single', '变网页', 11_000)).toBe(true);
      const afterFlip = await translationCacheDb.totals.get('totals');
      expect(afterFlip?.videoEntries).toBe(2);
      expect(afterFlip?.entries).toBe(3);

      // setDeferred / setManyDeferred preserve video scope and survive >24h sweep
      expect(await translationCache.setDeferred('v-def', '延迟视频', 10_000, {scope: 'video'})).toBe(true);
      expect(await translationCache.setManyDeferred([
        {key: 'v-def2', value: '延迟视频2', scope: 'video'},
        {key: 'w-def', value: '延迟网页'},
      ], 10_000)).toBe(true);
      await translationCache.flushPendingWrites();
      await translationCache.cleanup(10_000 + TRANSLATION_CACHE_TTL_MS + 5_000);
      await expect(translationCacheDb.entries.get('v-def')).resolves.toMatchObject({scope: 'video'});
      await expect(translationCacheDb.entries.get('w-def')).resolves.toBeUndefined();
      // Remove expired video record via getMany updates video totals accurately
      await expect(translationCache.getMany(['v-def', 'v-def2'], 10_000 + TRANSLATION_CACHE_VIDEO_TTL_MS + 1)).resolves.toEqual([null, null]);

      // 3. Symmetric entry quota protection within maxEntries=100 (videoCap=50, webCap=50)
      await translationCache.clear();
      await translationCache.setLimits({maxBytes: TRANSLATION_CACHE_MAX_BYTES, maxEntries: 100}, 100);
      const videoSeed = Array.from({length: 30}, (_, i) => ({key: `vs-${i}`, value: `视频${i}`, scope: 'video' as const}));
      const webFlood = Array.from({length: 80}, (_, i) => ({key: `wf-${i}`, value: `网页${i}`}));
      await translationCache.setMany(videoSeed, 1_000);
      await translationCache.setMany(webFlood, 2_000);
      // All 30 older video entries survive high-churn web browsing; oldest 10 web entries evicted
      expect(await translationCacheDb.entries.where('key').startsWith('vs-').count()).toBe(30);
      expect(await translationCacheDb.entries.where('key').startsWith('wf-').count()).toBe(70);

      // Symmetric reverse: video flood >50% cannot evict web entries within web's 50% reserve
      await translationCache.clear();
      await translationCache.setLimits({maxBytes: TRANSLATION_CACHE_MAX_BYTES, maxEntries: 100}, 100);
      const webSeed = Array.from({length: 30}, (_, i) => ({key: `ws-${i}`, value: `网${i}`}));
      const videoFlood = Array.from({length: 80}, (_, i) => ({key: `vf-${i}`, value: `视${i}`, scope: 'video' as const}));
      await translationCache.setMany(webSeed, 1_000);
      await translationCache.setMany(videoFlood, 2_000);
      expect(await translationCacheDb.entries.where('key').startsWith('ws-').count()).toBe(30);
      expect(await translationCacheDb.entries.where('key').startsWith('vf-').count()).toBe(70);

      // 4. Symmetric byte quota protection within maxBytes=1MB (videoCapBytes=512KB, webCapBytes=512KB)
      await translationCache.clear();
      const oneMb = 1024 * 1024;
      await translationCache.setLimits({maxBytes: oneMb, maxEntries: 100}, 100);
      const payload = 'a'.repeat(100_000);
      await translationCache.setMany([
        {key: 'bv-0', value: payload, scope: 'video'},
        {key: 'bv-1', value: payload, scope: 'video'},
        {key: 'bv-2', value: payload, scope: 'video'},
        {key: 'bv-3', value: payload, scope: 'video'},
      ], 1_000);
      await translationCache.setMany([
        {key: 'bw-0', value: payload},
        {key: 'bw-1', value: payload},
        {key: 'bw-2', value: payload},
        {key: 'bw-3', value: payload},
        {key: 'bw-4', value: payload},
        {key: 'bw-5', value: payload},
        {key: 'bw-6', value: payload},
      ], 2_000);
      expect(await translationCacheDb.entries.where('key').startsWith('bv-').count()).toBe(4);
      expect((await translationCacheDb.totals.get('totals'))!.bytes).toBeLessThanOrEqual(oneMb);

      // Reverse byte overflow: video >512KB evicts oldest video while protecting <=512KB web
      await translationCache.clear();
      await translationCache.setLimits({maxBytes: oneMb, maxEntries: 100}, 100);
      await translationCache.setMany([
        {key: 'rbw-0', value: payload},
        {key: 'rbw-1', value: payload},
        {key: 'rbw-2', value: payload},
      ], 1_000);
      await translationCache.setMany(
        Array.from({length: 9}, (_, i) => ({key: `rbv-${i}`, value: payload, scope: 'video' as const})),
        2_000,
      );
      expect(await translationCacheDb.entries.where('key').startsWith('rbw-').count()).toBe(3);
      expect((await translationCacheDb.totals.get('totals'))!.bytes).toBeLessThanOrEqual(oneMb);

      // 5. clear() wipes both scopes atomically
      await translationCache.clear();
      expect(await translationCacheDb.entries.count()).toBe(0);
      expect(await translationCacheDb.totals.count()).toBe(0);
    } finally {
      await resetCache();
    }
  });

  it('uses 30-day createdAt cutoff during prune when video entries exist so valid 1-30d video entries are not scanned', async () => {
    await resetCache();
    try {
      const baseTime = 100_000;
      const now = baseTime + 2 * TRANSLATION_CACHE_TTL_MS;
      expect(await translationCache.set('valid-video-2d', '视频两日', baseTime, {scope: 'video'})).toBe(true);
      await translationCacheDb.entries.put(record('ancient-legacy', {
        createdAt: now - TRANSLATION_CACHE_VIDEO_TTL_MS - 1,
        expiresAt: now + TRANSLATION_CACHE_VIDEO_TTL_MS,
      }));
      const whereSpy = vi.spyOn(translationCacheDb.entries, 'where');

      await translationCache.cleanup(now);

      const orSpyCalls = whereSpy.mock.results
        .map(result => result.value as {belowOrEqual?: (value: number) => unknown})
        .filter(Boolean);
      expect(orSpyCalls.length).toBeGreaterThan(0);
      await expect(translationCacheDb.entries.get('valid-video-2d')).resolves.toMatchObject({scope: 'video'});
      await expect(translationCacheDb.entries.get('ancient-legacy')).resolves.toBeUndefined();

      // When totals.videoEntries is 0 (e.g. out-of-sync metadata), the legacy 24h createdAt scan still guards live video entries via isExpired()
      await resetCache();
      await translationCacheDb.totals.put({id: 'totals', bytes: 0, entries: 0, videoBytes: 0, videoEntries: 0});
      await translationCacheDb.entries.put({
        ...record('desynced-live-video', {
          createdAt: baseTime,
          expiresAt: baseTime + TRANSLATION_CACHE_VIDEO_TTL_MS,
        }),
        scope: 'video',
      });
      await translationCache.cleanup(now);
      await expect(translationCacheDb.entries.get('desynced-live-video')).resolves.toMatchObject({scope: 'video'});
    } finally {
      await resetCache();
    }
  });
});
