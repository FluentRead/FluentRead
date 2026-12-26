/**
 * @file tests/ttsPersistentAudioCache.test.ts
 * 文件职责：验证 CacheStorage 持久化 L2 TTS 音频存储与 TtsAudioCache 的 L1/L2 协同读写、淘汰、防碰撞和降级容错。
 * 主要内容：模拟 CacheStorage 覆盖 get/set/delete/clear、哈希键校验、TTL 过期、条数与字节上限淘汰、空音频/超大音频跳过、异常静默降级、并发 L2 去重以及写穿回调。
 * 模块边界：只测试 platform/tts/persistentAudioCache 与 core/tts/audioCache，不触碰真实浏览器存储或网络。
 */

import {describe, expect, it, vi} from 'vitest';
import {TtsAudioCache, type TtsCachedAudioPayload, type TtsPersistentAudioStore} from '@/src/core/tts/audioCache';
import {
    createBrowserTtsAudioStore,
    DEFAULT_TTS_PERSISTENT_CACHE_NAME,
} from '@/src/platform/tts/persistentAudioCache';

class FakeCache {
    readonly entries = new Map<string, Response>();

    async match(request: RequestInfo | URL): Promise<Response | undefined> {
        const key = typeof request === 'string' ? request : request instanceof URL ? request.toString() : request.url;
        const found = this.entries.get(key);
        return found ? found.clone() : undefined;
    }

    async put(request: RequestInfo | URL, response: Response): Promise<void> {
        const key = typeof request === 'string' ? request : request instanceof URL ? request.toString() : request.url;
        this.entries.set(key, response.clone());
    }

    async delete(request: RequestInfo | URL): Promise<boolean> {
        const key = typeof request === 'string' ? request : request instanceof URL ? request.toString() : request.url;
        return this.entries.delete(key);
    }

    async keys(): Promise<Request[]> {
        return [...this.entries.keys()].map((url) => new Request(url));
    }
}

function createFakeCacheStorage(cache = new FakeCache()): {storage: CacheStorage; cache: FakeCache} {
    const map = new Map<string, FakeCache>([[DEFAULT_TTS_PERSISTENT_CACHE_NAME, cache]]);
    const storage = {
        open: vi.fn(async (name: string) => {
            let target = map.get(name);
            if (!target) {
                target = new FakeCache();
                map.set(name, target);
            }
            return target as unknown as Cache;
        }),
        delete: vi.fn(async (name: string) => map.delete(name)),
    } as unknown as CacheStorage;
    return {storage, cache};
}

function makePayload(size = 8, voice = 'en-US-AvaMultilingualNeural'): TtsCachedAudioPayload {
    return {
        audio: new Uint8Array(size).fill(42).buffer,
        contentType: 'audio/mpeg',
        voice,
        source: 'edge',
    };
}

describe('persistent CacheStorage TTS audio store', () => {
    it('stores, reads, preserves metadata, validates keys/expiry/size and clears entries', async () => {
        let now = 1_000;
        const {storage, cache} = createFakeCacheStorage();
        const store = createBrowserTtsAudioStore({
            caches: storage,
            maxEntries: 2,
            maxBytes: 20,
            maxEntryBytes: 12,
            ttlMs: 500,
            now: () => now,
        });

        expect(await store.get('missing')).toBeUndefined();

        // Empty and oversized entries are ignored.
        await store.set('empty', makePayload(0), 500);
        await store.set('too-big', makePayload(13), 500);
        expect(cache.entries.size).toBe(0);

        const timedPayload: TtsCachedAudioPayload = {
            audio: new Uint8Array([1, 2, 3, 4]).buffer,
            contentType: '',
            voice: 'af_maple',
            timings: [{startChar: 0, endChar: 2, startTime: 0, endTime: 0.5}],
        };
        await store.set('k1', timedPayload, 1_000);
        const hit = await store.get('k1');
        expect(hit).toEqual({
            audio: new Uint8Array([1, 2, 3, 4]).buffer,
            contentType: 'audio/mpeg',
            voice: 'af_maple',
            timings: [{startChar: 0, endChar: 2, startTime: 0, endTime: 0.5}],
        });

        // Evicts oldest entry when exceeding maxEntries / maxBytes.
        now = 2_000;
        await store.set('k2', makePayload(10, 'v2'), 5_000);
        now = 3_000;
        await store.set('k3', makePayload(10, 'v3'), 5_000);
        expect(await store.get('k1')).toBeUndefined();
        expect((await store.get('k2'))?.voice).toBe('v2');
        expect((await store.get('k3'))?.voice).toBe('v3');

        // Delete removes a single entry.
        await store.delete('k2');
        expect(await store.get('k2')).toBeUndefined();

        // Default TTL parameter & Content-Type fallback when response lacks header.
        const defaultStore = createBrowserTtsAudioStore({caches: storage, now: () => now});
        await defaultStore.set('default-ttl', {
            audio: new Uint8Array([9, 9]).buffer,
            contentType: 'audio/wav',
            voice: 'v-default',
            source: 'google',
        }, undefined as unknown as number);
        expect((await defaultStore.get('default-ttl'))?.contentType).toBe('audio/wav');

        // Clear deletes the entire named cache.
        await store.clear();
        expect(await store.get('k3')).toBeUndefined();
    });

    it('rejects tampered metadata, key mismatch, empty body, missing response and expired entries', async () => {
        let now = 10_000;
        const {storage, cache} = createFakeCacheStorage();
        const store = createBrowserTtsAudioStore({caches: storage, maxEntries: 1, maxBytes: 100, now: () => now});

        await store.set('real-key', makePayload(4, 'v1'), 1_000);
        const [url] = [...cache.entries.keys()];
        const original = cache.entries.get(url!)!;

        // Key mismatch guard prevents hash collisions from returning wrong audio.
        const mismatchMeta = encodeURIComponent(JSON.stringify({
            key: 'other-key',
            voice: 'v1',
            bytes: 4,
            createdAt: now,
            expiresAt: now + 1_000,
        }));
        cache.entries.set(url!, new Response(new Uint8Array([1, 2, 3, 4]), {
            headers: {'X-FluentRead-Tts-Meta': mismatchMeta},
        }));
        expect(await store.get('real-key')).toBeUndefined();

        // Invalid JSON metadata and missing metadata are purged.
        cache.entries.set(url!, new Response(new Uint8Array([1]), {headers: {'X-FluentRead-Tts-Meta': '%not-json'}}));
        expect(await store.get('real-key')).toBeUndefined();
        cache.entries.set(url!, new Response(new Uint8Array([1])));
        expect(await store.get('real-key')).toBeUndefined();
        cache.entries.set(url!, new Response(new Uint8Array([1]), {
            headers: {'X-FluentRead-Tts-Meta': encodeURIComponent(JSON.stringify({key: 'real-key'}))},
        }));
        expect(await store.get('real-key')).toBeUndefined();

        // Empty body is deleted on read.
        cache.entries.set(url!, new Response(new Uint8Array(0), {
            headers: {'X-FluentRead-Tts-Meta': original.headers.get('X-FluentRead-Tts-Meta')!},
        }));
        expect(await store.get('real-key')).toBeUndefined();

        // Missing Content-Type defaults to audio/mpeg.
        const validMeta = encodeURIComponent(JSON.stringify({
            key: 'no-ct',
            voice: 'v-no-ct',
            bytes: 2,
            createdAt: now,
            expiresAt: now + 1_000,
        }));
        await store.set('no-ct', makePayload(2, 'v-no-ct'), 1_000);
        const [noCtUrl] = [...cache.entries.keys()];
        cache.entries.set(noCtUrl!, new Response(new Uint8Array([5, 6]), {
            headers: {'X-FluentRead-Tts-Meta': validMeta},
        }));
        cache.entries.get(noCtUrl!)!.headers.delete('Content-Type');
        expect((await store.get('no-ct'))?.contentType).toBe('audio/mpeg');

        // pruneOverflow purges expired items and handles match returning undefined.
        const expiringCache = new FakeCache();
        const origMatch = expiringCache.match.bind(expiringCache);
        const {storage: expStorage} = createFakeCacheStorage(expiringCache);
        const expStore = createBrowserTtsAudioStore({caches: expStorage, maxEntries: 2, maxBytes: 100, now: () => now});
        await expStore.set('old', makePayload(4), 100);
        expiringCache.entries.set('https://fluentread-tts-cache.local/v1/ghost', new Response('x'));
        expiringCache.match = async (req) => {
            const key = typeof req === 'string' ? req : req instanceof URL ? req.toString() : req.url;
            if (key.endsWith('/ghost')) return undefined;
            return origMatch(req);
        };
        now += 200;
        await expStore.set('fresh', makePayload(4), 1_000);
        expect(await expStore.get('old')).toBeUndefined();
        expect(await expStore.get('fresh')).toBeDefined();

        // Byte-budget-only eviction when entry count is still under maxEntries.
        const {storage: byteStorage} = createFakeCacheStorage();
        const byteStore = createBrowserTtsAudioStore({caches: byteStorage, maxEntries: 10, maxBytes: 12, now: () => now});
        await byteStore.set('b1', makePayload(6, 'b1'), 1_000);
        now += 10;
        await byteStore.set('b2', makePayload(6, 'b2'), 1_000);
        now += 10;
        await byteStore.set('b3', makePayload(6, 'b3'), 1_000);
        expect(await byteStore.get('b1')).toBeUndefined();
        expect((await byteStore.get('b2'))?.voice).toBe('b2');
        expect((await byteStore.get('b3'))?.voice).toBe('b3');

        // Expiry check on get deletes expired entry.
        now += 2_000;
        expect(await byteStore.get('b2')).toBeUndefined();
    });

    it('degrades gracefully when CacheStorage is unavailable or throws', async () => {
        const originalCaches = (globalThis as {caches?: CacheStorage}).caches;
        try {
            Object.defineProperty(globalThis, 'caches', {value: undefined, configurable: true, writable: true});
            const missingStore = createBrowserTtsAudioStore();
            expect(await missingStore.get('k')).toBeUndefined();
            await expect(missingStore.set('k', makePayload(4), 1_000)).resolves.toBeUndefined();
            await expect(missingStore.delete('k')).resolves.toBeUndefined();
            await expect(missingStore.clear()).resolves.toBeUndefined();

            // open() throws.
            const failingOpen = {
                open: vi.fn(async () => { throw new Error('quota'); }),
                delete: vi.fn(async () => { throw new Error('delete err'); }),
            } as unknown as CacheStorage;
            const failOpenStore = createBrowserTtsAudioStore({caches: failingOpen});
            expect(await failOpenStore.get('k')).toBeUndefined();
            await expect(failOpenStore.set('k', makePayload(4), 1_000)).resolves.toBeUndefined();
            await expect(failOpenStore.delete('k')).resolves.toBeUndefined();
            await expect(failOpenStore.clear()).resolves.toBeUndefined();

            // Methods on Cache throw.
            const failingCache = {
                match: vi.fn(async () => { throw new Error('match err'); }),
                put: vi.fn(async () => { throw new Error('put err'); }),
                delete: vi.fn(async () => { throw new Error('del err'); }),
                keys: vi.fn(async () => []),
            } as unknown as Cache;
            const failCacheStore = createBrowserTtsAudioStore({
                caches: {open: async () => failingCache, delete: async () => true} as unknown as CacheStorage,
            });
            expect(await failCacheStore.get('k')).toBeUndefined();
            await expect(failCacheStore.set('k', makePayload(4), 1_000)).resolves.toBeUndefined();
            await expect(failCacheStore.delete('k')).resolves.toBeUndefined();
        } finally {
            Object.defineProperty(globalThis, 'caches', {value: originalCaches, configurable: true, writable: true});
        }
    });

    it('integrates L2 persistentStore with TtsAudioCache (hit promotes to L1, coalesces, write-through, clear, fault tolerant)', async () => {
        const persisted = new Map<string, TtsCachedAudioPayload>();
        const persistentStore: TtsPersistentAudioStore = {
            get: vi.fn(async (key) => persisted.get(key)),
            set: vi.fn(async (key, payload) => { persisted.set(key, payload); }),
            delete: vi.fn(async (key) => { persisted.delete(key); }),
            clear: vi.fn(async () => { persisted.clear(); }),
        };

        const cache1 = new TtsAudioCache({persistentStore, ttlMs: 10_000});
        const producer = vi.fn(async () => makePayload(6, 'synthesized'));
        const first = await cache1.getOrSynthesize('hello', producer);
        expect(first).toMatchObject({cached: false, payload: {voice: 'synthesized'}});
        expect(persistentStore.set).toHaveBeenCalledWith('hello', expect.objectContaining({voice: 'synthesized'}), 10_000);

        // Simulate MV3 SW restart with a fresh L1 RAM cache sharing the same L2 store.
        const cache2 = new TtsAudioCache({persistentStore, ttlMs: 10_000});
        const producer2 = vi.fn(async () => makePayload(6, 'should-not-run'));
        const [a, b] = await Promise.all([
            cache2.getOrSynthesize('hello', producer2),
            cache2.getOrSynthesize('hello', producer2),
        ]);
        expect(a).toMatchObject({cached: true, payload: {voice: 'synthesized'}});
        expect(b).toMatchObject({cached: true, payload: {voice: 'synthesized'}});
        expect(producer2).not.toHaveBeenCalled();
        expect(persistentStore.get).toHaveBeenCalledTimes(2);
        expect(cache2.stats().entries).toBe(1);
        expect(cache2.stats().hits).toBeGreaterThanOrEqual(1);

        // Failing L2 get/set/clear does not break synthesis.
        const brokenStore: TtsPersistentAudioStore = {
            get: vi.fn(async () => { throw new Error('read fail'); }),
            set: vi.fn(async () => { throw new Error('write fail'); }),
            delete: vi.fn(async () => undefined),
            clear: vi.fn(async () => { throw new Error('clear fail'); }),
        };
        const cache3 = new TtsAudioCache({persistentStore: brokenStore});
        await expect(cache3.getOrSynthesize('k-broken', async () => makePayload(4, 'ok')))
            .resolves.toMatchObject({cached: false, payload: {voice: 'ok'}});
        cache3.clear();

        // Aborting while L2 lookup is in-flight cancels synthesis.
        let releaseLookup!: (v: TtsCachedAudioPayload | undefined) => void;
        const slowStore: TtsPersistentAudioStore = {
            get: vi.fn(() => new Promise<TtsCachedAudioPayload | undefined>((resolve) => { releaseLookup = resolve; })),
            set: vi.fn(async () => undefined),
            delete: vi.fn(async () => undefined),
            clear: vi.fn(async () => undefined),
        };
        const cache4 = new TtsAudioCache({persistentStore: slowStore});
        const ac = new AbortController();
        const slowProducer = vi.fn(async () => makePayload(4, 'never'));
        const pendingAbort = cache4.getOrSynthesize('slow', slowProducer, ac.signal);
        await vi.waitFor(() => expect(slowStore.get).toHaveBeenCalledOnce());
        ac.abort();
        releaseLookup(undefined);
        await expect(pendingAbort).rejects.toMatchObject({name: 'AbortError'});
        expect(slowProducer).not.toHaveBeenCalled();
    });
});
