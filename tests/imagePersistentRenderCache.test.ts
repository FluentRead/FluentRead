/**
 * @file tests/imagePersistentRenderCache.test.ts
 * 文件职责：验证图片翻译 L3 IndexedDB 持久化渲染计划缓存的键构建、TTL 过期清理、字节配额 LRU 淘汰、异常降级以及与 runtimeCache L1 缓存的桥接语义。
 * 主要内容：提供可触发升级、游标、事务中止、配额超限与连接重置的内存态 IndexedDB 仿真器，覆盖 persistentRenderCache.ts 的全部公共契约与降级分支，并验证 runtimeCache.ts 的 lookupPersistentRenderPlan、storePersistentRenderPlan、clearPersistentRenderPlanCache 与 clearMangaCache 联动。
 * 模块边界：仅导入持久化缓存与 runtimeCache 及其最小配置桩，不触发真实网络、ONNX 推理或后台消息通信。
 */
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {ImageRenderPlan} from '@/src/features/image-translation/core/sceneIr';

const rawConfig = vi.hoisted(() => ({
    on: true,
    disableImageTranslator: false,
    imageTranslationMangaEnabled: true,
    imageTranslationMangaCachePages: 12,
    imageTranslationService: '',
    from: 'en',
    to: 'zh-Hans',
    service: 'google',
    useCache: true,
    glossaryEnabled: false,
    glossaryLibraries: [] as unknown,
    featureModels: undefined as Record<string, Record<string, string>> | undefined,
    model: {} as Record<string, string>,
    customModel: {} as Record<string, string>,
}));

vi.mock('@/src/platform/browser/runtimeMessages', () => ({sendRuntimeMessage: vi.fn()}));
vi.mock('@/src/services/config/store', () => ({
    config: rawConfig,
    subscribeConfig: () => () => undefined,
    requestConfigPatch: vi.fn(),
}));
vi.mock('@/src/features/image-translation/content/mangaCompositor', () => ({
    composeMangaPage: vi.fn(),
}));

import {
    buildPersistentRenderCacheKey,
    createPersistentRenderCache,
    estimatePersistentRenderPlanBytes,
    PERSISTENT_RENDER_CACHE_DB_NAME,
    PERSISTENT_RENDER_CACHE_MAX_BYTES,
    PERSISTENT_RENDER_CACHE_SCHEMA_VERSION,
    PERSISTENT_RENDER_CACHE_STORE_NAME,
    PERSISTENT_RENDER_CACHE_TTL_MS,
    persistentRenderCache,
    type PersistentRenderCache,
    type PersistentRenderPlanPayload,
} from '@/src/features/image-translation/runtime/content/persistentRenderCache';
import {
    clearMangaCache,
    clearPersistentRenderPlanCache,
    getCachedRenderPlan,
    lookupPersistentRenderPlan,
    saveCachedRenderPlan,
    storePersistentRenderPlan,
} from '@/src/features/image-translation/content/runtimeCache';

interface FakeDbOptions {
    failOpen?: Error | null;
    throwOpen?: Error;
    preExistingStore?: boolean;
    preExistingIndex?: boolean;
    failGet?: Error | null;
    failCursor?: Error | null;
    failTx?: Error | null;
    abortTx?: Error | null;
    abortTxNullError?: boolean;
    failTxNullError?: boolean;
    failGetNullError?: boolean;
    failCursorNullError?: boolean;
    failOpenNullError?: boolean;
    throwOnPut?: Error;
    abortOnPut?: boolean;
    maxRecords?: number;
}

function makePlan(overrides: Partial<ImageRenderPlan> = {}): ImageRenderPlan {
    return {
        width: 400,
        height: 240,
        isOpaquePage: true,
        mode: 'vector-overlay',
        vectorErases: [{x: 0, y: 0, width: 100, height: 20, fill: [255, 255, 255]}],
        highlightErases: [{x: 10, y: 20, width: 40, height: 12, background: [255, 255, 255], highlight: [255, 255, 0]}],
        texturePatches: [{x: 0, y: 0, width: 10, height: 10, mimeType: 'image/png', dataBase64: 'AAAA'}],
        textBlocks: [{
            id: 1,
            text: '你好',
            bbox: {x0: 0, y0: 0, x1: 80, y1: 20},
            align: 'left',
            fontSize: 16,
            lineHeight: 20,
            fontWeight: 400,
            fontStyle: 'sans',
            color: '#111111',
            backgroundColor: '#ffffff',
            strokeColor: '#000000',
        }],
        ...overrides,
    };
}

function makePayload(overrides: Partial<PersistentRenderPlanPayload> = {}): PersistentRenderPlanPayload {
    return {
        renderPlan: makePlan(),
        lines: [{
            text: '你好',
            sourceText: 'Hello',
            bbox: {x0: 0, y0: 0, x1: 80, y1: 20},
            backgroundColor: '#ffffff',
        }],
        imageUnchanged: false,
        ...overrides,
    };
}

function createFakeIndexedDb(initialOptions: FakeDbOptions = {}) {
    const options = initialOptions;
    const records = new Map<string, Record<string, unknown>>();
    const storeNames = new Set<string>(options.preExistingStore ? [PERSISTENT_RENDER_CACHE_STORE_NAME] : []);
    const indexNames = new Set<string>(options.preExistingIndex ? ['lastAccessedAt'] : []);
    let openedDbCount = 0;
    let closeCount = 0;
    let lastDb: {
        onversionchange: (() => void) | null;
        onclose: (() => void) | null;
        close: () => void;
    } | null = null;
    let lastOpenedName: string | undefined;
    let lastOpenedVersion: number | undefined;
    const txModes: string[] = [];

    const schedule = (fn: () => void) => queueMicrotask(fn);

    const makeTx = (storeName: string) => {
        const snapshot = new Map<string, Record<string, unknown>>();
        for (const [key, value] of records.entries()) snapshot.set(key, structuredClone(value));
        let pendingOps = 0;
        let finished = false;
        let failed = false;

        let commitToken = 0;

        const tx = {
            error: null as DOMException | Error | null,
            oncomplete: null as (() => void) | null,
            onerror: null as (() => void) | null,
            onabort: null as (() => void) | null,
            objectStore(name: string) {
                expect(name).toBe(storeName);
                const commitIfIdle = () => {
                    if (finished || pendingOps > 0) return;
                    const token = ++commitToken;
                    setTimeout(() => {
                        if (finished || pendingOps > 0 || token !== commitToken) return;
                        finished = true;
                        if (options.failTx || options.failTxNullError) {
                            records.clear();
                            for (const [k, v] of snapshot.entries()) records.set(k, v);
                            tx.error = options.failTxNullError ? null : (options.failTx ?? null);
                            tx.onerror?.();
                            return;
                        }
                        if (options.abortTx || options.abortTxNullError) {
                            records.clear();
                            for (const [k, v] of snapshot.entries()) records.set(k, v);
                            tx.error = options.abortTxNullError ? null : (options.abortTx ?? null);
                            tx.onabort?.();
                            return;
                        }
                        if (failed) return;
                        tx.oncomplete?.();
                    }, 0);
                };

                const runOp = <T>(work: () => T, fail?: Error | null, nullErr?: boolean): IDBRequest<T> => {
                    pendingOps += 1;
                    const req = {
                        result: undefined as T,
                        error: null as Error | null,
                        onsuccess: null as (() => void) | null,
                        onerror: null as (() => void) | null,
                    } as unknown as IDBRequest<T>;
                    schedule(() => {
                        pendingOps -= 1;
                        if (fail || nullErr) {
                            failed = true;
                            (req as unknown as {error: Error | null}).error = nullErr ? null : (fail ?? null);
                            req.onerror?.(new Event('error'));
                            if (!finished) {
                                finished = true;
                                records.clear();
                                for (const [k, v] of snapshot.entries()) records.set(k, v);
                                tx.error = nullErr ? null : (fail ?? null);
                                tx.onabort?.();
                            }
                            return;
                        }
                        try {
                            (req as unknown as {result: T}).result = work();
                            req.onsuccess?.(new Event('success'));
                        } catch (error) {
                            failed = true;
                            (req as unknown as {error: Error}).error = error as Error;
                            req.onerror?.(new Event('error'));
                            if (!finished) {
                                finished = true;
                                records.clear();
                                for (const [k, v] of snapshot.entries()) records.set(k, v);
                                tx.error = error as Error;
                                tx.onabort?.();
                            }
                            return;
                        }
                        commitIfIdle();
                    });
                    return req;
                };

                return {
                    get(key: string) {
                        return runOp(
                            () => {
                                const hit = records.get(key);
                                return hit ? structuredClone(hit) : undefined;
                            },
                            options.failGet,
                            options.failGetNullError,
                        );
                    },
                    put(value: Record<string, unknown>) {
                        if (options.throwOnPut) throw options.throwOnPut;
                        return runOp(() => {
                            if (options.abortOnPut || (options.maxRecords !== undefined && records.size >= options.maxRecords && !records.has(String(value.key)))) {
                                const quotaErr = new Error('QuotaExceededError');
                                quotaErr.name = 'QuotaExceededError';
                                throw quotaErr;
                            }
                            records.set(String(value.key), structuredClone(value));
                            return value.key;
                        });
                    },
                    delete(key: string) {
                        return runOp(() => {
                            records.delete(key);
                            return undefined;
                        });
                    },
                    clear() {
                        return runOp(() => {
                            records.clear();
                            return undefined;
                        });
                    },
                    index(indexName: string) {
                        expect(indexName).toBe('lastAccessedAt');
                        return {
                            openCursor() {
                                pendingOps += 1;
                                const req = {
                                    result: null as IDBCursorWithValue | null,
                                    error: null as Error | null,
                                    onsuccess: null as (() => void) | null,
                                    onerror: null as (() => void) | null,
                                } as unknown as IDBRequest<IDBCursorWithValue | null>;
                                const sorted = Array.from(records.entries()).sort(([, a], [, b]) => {
                                    const ta = typeof a.lastAccessedAt === 'number' ? a.lastAccessedAt : -Infinity;
                                    const tb = typeof b.lastAccessedAt === 'number' ? b.lastAccessedAt : -Infinity;
                                    return ta - tb;
                                });
                                let position = 0;
                                const step = () => {
                                    schedule(() => {
                                        if (options.failCursor || options.failCursorNullError) {
                                            pendingOps -= 1;
                                            failed = true;
                                            (req as unknown as {error: Error | null}).error = options.failCursorNullError ? null : (options.failCursor ?? null);
                                            req.onerror?.(new Event('error'));
                                            return;
                                        }
                                        if (position >= sorted.length) {
                                            pendingOps -= 1;
                                            (req as unknown as {result: null}).result = null;
                                            req.onsuccess?.(new Event('success'));
                                            commitIfIdle();
                                            return;
                                        }
                                        const [entryKey, entryValue] = sorted[position++];
                                        const cursor = {
                                            value: structuredClone(entryValue),
                                            delete() {
                                                records.delete(entryKey);
                                            },
                                            continue() {
                                                step();
                                            },
                                        } as unknown as IDBCursorWithValue;
                                        (req as unknown as {result: IDBCursorWithValue}).result = cursor;
                                        req.onsuccess?.(new Event('success'));
                                    });
                                };
                                step();
                                return req;
                            },
                        };
                    },
                    indexNames: {
                        contains: (name: string) => indexNames.has(name),
                    },
                    createIndex: (name: string) => {
                        indexNames.add(name);
                    },
                };
            },
        };

        return tx as unknown as IDBTransaction;
    };

    const factory = {
        open(name: string, version?: number) {
            lastOpenedName = name;
            lastOpenedVersion = version;
            if (options.throwOpen) throw options.throwOpen;
            const req = {
                result: null as unknown as IDBDatabase,
                error: null as Error | null,
                transaction: null as unknown as IDBTransaction,
                onupgradeneeded: null as (() => void) | null,
                onsuccess: null as (() => void) | null,
                onerror: null as (() => void) | null,
            } as unknown as IDBOpenDBRequest;
            schedule(() => {
                if (options.failOpen || options.failOpenNullError) {
                    (req as unknown as {error: Error | null}).error = options.failOpenNullError ? null : (options.failOpen ?? null);
                    req.onerror?.(new Event('error'));
                    return;
                }
                openedDbCount += 1;
                const upgradeStore = {
                    indexNames: {contains: (indexName: string) => indexNames.has(indexName)},
                    createIndex: (indexName: string) => { indexNames.add(indexName); },
                };
                const db = {
                    onversionchange: null as (() => void) | null,
                    onclose: null as (() => void) | null,
                    objectStoreNames: {contains: (storeName: string) => storeNames.has(storeName)},
                    createObjectStore: (storeName: string) => {
                        storeNames.add(storeName);
                        return upgradeStore;
                    },
                    transaction: (storeName: string, mode = 'readonly') => {
                        txModes.push(mode);
                        return makeTx(storeName);
                    },
                    close: () => {
                        closeCount += 1;
                    },
                };
                lastDb = db;
                (req as unknown as {result: IDBDatabase}).result = db as unknown as IDBDatabase;
                (req as unknown as {transaction: {objectStore: () => typeof upgradeStore}}).transaction = {
                    objectStore: () => upgradeStore,
                };
                req.onupgradeneeded?.({} as IDBVersionChangeEvent);
                req.onsuccess?.(new Event('success'));
            });
            return req;
        },
    } as unknown as IDBFactory;

    return {
        factory,
        records,
        options,
        stats: () => ({openedDbCount, closeCount, lastDb, lastOpenedName, lastOpenedVersion, txModes: [...txModes]}),
    };
}

describe('persistentRenderCache core', () => {
    it('exports expected database, capacity, TTL and schema constants', () => {
        expect(PERSISTENT_RENDER_CACHE_DB_NAME).toBe('fr-image-render-cache-v1');
        expect(PERSISTENT_RENDER_CACHE_MAX_BYTES).toBe(50 * 1024 * 1024);
        expect(PERSISTENT_RENDER_CACHE_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
        expect(PERSISTENT_RENDER_CACHE_SCHEMA_VERSION).toBe(1);
    });

    it('builds stable semantic keys omitting per-tab configurationRevision', () => {
        const base = {
            sourceKey: ' https://example.test/page.png ',
            sourceLang: ' en ',
            targetLang: ' zh-Hans ',
            service: ' openai ',
            model: ' gpt-5 ',
            glossaryRevision: ' rev-1 ',
        };
        const withRevision1 = {...base, configurationRevision: 1} as typeof base;
        const withRevision99 = {...base, configurationRevision: 99} as typeof base;

        const key1 = buildPersistentRenderCacheKey(withRevision1);
        const key2 = buildPersistentRenderCacheKey(withRevision99);
        expect(key1).toBe(key2);
        expect(key1).not.toContain('99');
        expect(key1).toBe(JSON.stringify([1, 'https://example.test/page.png', 'en', 'zh-Hans', 'openai', 'gpt-5', 'rev-1']));

        expect(buildPersistentRenderCacheKey({...base, schemaVersion: 2})).not.toBe(key1);
        expect(buildPersistentRenderCacheKey({...base, sourceLang: 'ja'})).not.toBe(key1);
        expect(buildPersistentRenderCacheKey({...base, targetLang: 'en'})).not.toBe(key1);
        expect(buildPersistentRenderCacheKey({...base, service: 'google'})).not.toBe(key1);
        expect(buildPersistentRenderCacheKey({...base, model: 'other'})).not.toBe(key1);
        expect(buildPersistentRenderCacheKey({...base, glossaryRevision: 'rev-2'})).not.toBe(key1);
    });

    it('estimates payload bytes including optional color and sourceText fields', () => {
        const rich = makePayload({
            lines: [{
                text: '你好',
                sourceText: 'Hello',
                bbox: {x0: 0, y0: 0, x1: 80, y1: 20},
                backgroundColor: '#ffffff',
                translationFailed: true,
            }],
        });
        expect(rich.lines[0].translationFailed).toBe(true);
        const minimal = makePayload({
            renderPlan: makePlan({
                vectorErases: [],
                highlightErases: [],
                texturePatches: [],
                textBlocks: [{
                    id: 1,
                    text: 'a',
                    bbox: {x0: 0, y0: 0, x1: 1, y1: 1},
                    align: 'left',
                    fontSize: 12,
                    lineHeight: 14,
                    fontWeight: 400,
                    fontStyle: 'sans',
                    color: '#000',
                }],
            }),
            lines: [{text: 'a', bbox: {x0: 0, y0: 0, x1: 1, y1: 1}, backgroundColor: '#fff'}],
        });
        expect(estimatePersistentRenderPlanBytes(rich)).toBeGreaterThan(estimatePersistentRenderPlanBytes(minimal));
    });

    it('persists, reads, refreshes LRU order, evicts by byte budget, overwrites keys, deletes and clears', async () => {
        let clock = 1_000;
        const fake = createFakeIndexedDb();
        const smallPayload = makePayload({
            renderPlan: makePlan({vectorErases: [], highlightErases: [], texturePatches: [], textBlocks: []}),
            lines: [],
        });
        const entryBytes = estimatePersistentRenderPlanBytes(smallPayload);
        const cache = createPersistentRenderCache({
            indexedDB: fake.factory,
            maxBytes: entryBytes * 2,
            ttlMs: 10_000,
            now: () => clock,
        });

        expect(await cache.get('')).toBeUndefined();
        expect(await cache.put('', smallPayload)).toBe(false);
        expect(await cache.delete('')).toBe(false);
        expect(await cache.get('missing')).toBeUndefined();
        expect(fake.stats().txModes).toEqual(['readonly']);

        expect(await cache.put('k1', smallPayload)).toBe(true);
        clock += 10;
        expect(await cache.put('k2', smallPayload)).toBe(true);
        // Touch k1 so k2 becomes the LRU victim.
        clock += 10;
        expect(await cache.get('k1')).toEqual(smallPayload);
        // Overwriting k1 replaces its bytes rather than double-counting.
        clock += 10;
        expect(await cache.put('k1', smallPayload)).toBe(true);
        expect(fake.records.size).toBe(2);

        // Inserting k3 evicts k2 (oldest lastAccessedAt), retaining k1 and k3.
        clock += 10;
        expect(await cache.put('k3', smallPayload)).toBe(true);
        expect(await cache.get('k2')).toBeUndefined();
        expect(await cache.get('k1')).toEqual(smallPayload);
        expect(await cache.get('k3')).toEqual(smallPayload);

        expect(await cache.delete('k1')).toBe(true);
        expect(await cache.get('k1')).toBeUndefined();
        expect(await cache.clear()).toBe(true);
        expect(fake.records.size).toBe(0);
        expect(fake.stats().lastOpenedName).toBe(PERSISTENT_RENDER_CACHE_DB_NAME);
        expect(fake.stats().lastOpenedVersion).toBe(1);
        expect(fake.stats().openedDbCount).toBe(1);

        // Pre-existing store and index upgrade path + versionchange/onclose connection reset.
        const preExisting = createFakeIndexedDb({preExistingStore: true, preExistingIndex: true});
        const cache2 = createPersistentRenderCache({indexedDB: preExisting.factory, now: () => clock});
        expect(await cache2.put('a', smallPayload)).toBe(true);
        preExisting.stats().lastDb?.onversionchange?.();
        expect(preExisting.stats().closeCount).toBe(1);
        expect(await cache2.get('a')).toEqual(smallPayload);
        preExisting.stats().lastDb?.onclose?.();
        expect(await cache2.get('a')).toEqual(smallPayload);
        expect(preExisting.stats().openedDbCount).toBe(3);

        // Stale onclose after globalThis.indexedDB swaps must not reset the active factory connection.
        const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
        const factoryA = createFakeIndexedDb();
        const factoryB = createFakeIndexedDb();
        const dynamicCache = createPersistentRenderCache({now: () => clock});
        try {
            Object.defineProperty(globalThis, 'indexedDB', {configurable: true, value: factoryA.factory});
            expect(await dynamicCache.put('k-a', smallPayload)).toBe(true);
            Object.defineProperty(globalThis, 'indexedDB', {configurable: true, value: factoryB.factory});
            expect(await dynamicCache.put('k-b', smallPayload)).toBe(true);
            factoryA.stats().lastDb?.onclose?.();
            expect(await dynamicCache.get('k-b')).toEqual(smallPayload);
            expect(factoryB.stats().openedDbCount).toBe(1);
        } finally {
            if (originalDescriptor) Object.defineProperty(globalThis, 'indexedDB', originalDescriptor);
            else delete (globalThis as Record<string, unknown>).indexedDB;
        }
    });

    it('prunes expired and malformed records on read and write', async () => {
        let clock = 5_000;
        const fake = createFakeIndexedDb();
        const payload = makePayload({
            renderPlan: makePlan({vectorErases: [], highlightErases: [], texturePatches: [], textBlocks: []}),
            lines: [],
        });
        const cache = createPersistentRenderCache({
            indexedDB: fake.factory,
            maxBytes: 100_000,
            ttlMs: 1_000,
            now: () => clock,
        });

        expect(await cache.put('expiring', payload)).toBe(true);
        clock += 1_000;
        // Expired on read is deleted and returns undefined.
        expect(await cache.get('expiring')).toBeUndefined();
        expect(fake.records.has('expiring')).toBe(false);

        // Put an entry that expires before the next write, plus corrupt records.
        expect(await cache.put('old', payload)).toBe(true);
        fake.records.set('bad-non-object', 'oops' as unknown as Record<string, unknown>);
        fake.records.set('bad-record', {key: 'bad-record', bytes: 'nope', lastAccessedAt: 1, expiresAt: 999_999});
        fake.records.set('bad-bytes-nan', {key: 'bad-bytes-nan', bytes: Number.NaN, lastAccessedAt: 1, expiresAt: 999_999, payload});
        fake.records.set('bad-bytes-inf', {key: 'bad-bytes-inf', bytes: Number.POSITIVE_INFINITY, lastAccessedAt: 1, expiresAt: 999_999, payload});
        fake.records.set('bad-bytes-neg', {key: 'bad-bytes-neg', bytes: -1, lastAccessedAt: 1, expiresAt: 999_999, payload});
        fake.records.set('bad-payload-type', {key: 'bad-payload-type', bytes: 10, lastAccessedAt: 2, expiresAt: 999_999, payload: null});
        fake.records.set('bad-plan', {key: 'bad-plan', bytes: 10, lastAccessedAt: 3, expiresAt: 999_999, payload: {renderPlan: null, lines: [], imageUnchanged: false}});
        fake.records.set('bad-mode', {
            key: 'bad-mode',
            bytes: 10,
            lastAccessedAt: 4,
            expiresAt: 999_999,
            payload: {renderPlan: {...makePlan(), mode: 'unknown'}, lines: [], imageUnchanged: false},
        });
        expect(await cache.get('bad-non-object')).toBeUndefined();
        expect(await cache.get('bad-record')).toBeUndefined();
        expect(await cache.get('bad-bytes-nan')).toBeUndefined();
        expect(await cache.get('bad-bytes-inf')).toBeUndefined();
        expect(await cache.get('bad-bytes-neg')).toBeUndefined();
        expect(await cache.get('bad-payload-type')).toBeUndefined();
        expect(await cache.get('bad-plan')).toBeUndefined();
        expect(await cache.get('bad-mode')).toBeUndefined();

        fake.records.set('corrupt-on-write', {key: 'corrupt-on-write', bytes: 'oops', lastAccessedAt: 0, expiresAt: 999_999});
        fake.records.set('nan-on-write', {key: 'nan-on-write', bytes: Number.NaN, lastAccessedAt: 0, expiresAt: 999_999});
        fake.records.set('inf-on-write', {key: 'inf-on-write', bytes: Number.POSITIVE_INFINITY, lastAccessedAt: 0, expiresAt: 999_999});
        fake.records.set('neg-on-write', {key: 'neg-on-write', bytes: -10, lastAccessedAt: 0, expiresAt: 999_999});
        clock += 2_000;
        expect(await cache.put('fresh', payload)).toBe(true);
        expect(fake.records.has('old')).toBe(false);
        expect(fake.records.has('corrupt-on-write')).toBe(false);
        expect(fake.records.has('nan-on-write')).toBe(false);
        expect(fake.records.has('inf-on-write')).toBe(false);
        expect(fake.records.has('neg-on-write')).toBe(false);
        expect(fake.records.has('fresh')).toBe(true);
    });

    it('falls back gracefully when indexedDB is missing, getter throws, open/tx/cursor fails, oversized, or quota exceeds', async () => {
        const payload = makePayload();
        const oversizedCache = createPersistentRenderCache({
            indexedDB: createFakeIndexedDb().factory,
            maxBytes: 10,
        });
        expect(await oversizedCache.put('k', payload)).toBe(false);
        expect(await oversizedCache.put('k', null as unknown as PersistentRenderPlanPayload)).toBe(false);

        const zeroTtlCache = createPersistentRenderCache({
            indexedDB: createFakeIndexedDb().factory,
            ttlMs: 0,
        });
        expect(await zeroTtlCache.put('k', payload)).toBe(false);

        const nullIdbCache = createPersistentRenderCache({indexedDB: null});
        expect(await nullIdbCache.get('k')).toBeUndefined();
        expect(await nullIdbCache.put('k', payload)).toBe(false);
        expect(await nullIdbCache.delete('k')).toBe(false);
        expect(await nullIdbCache.clear()).toBe(false);

        // Default globalThis.indexedDB getter throwing SecurityError.
        const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
        Object.defineProperty(globalThis, 'indexedDB', {
            configurable: true,
            get() {
                throw new Error('SecurityError');
            },
        });
        try {
            expect(await persistentRenderCache.get('k')).toBeUndefined();
        } finally {
            if (originalDescriptor) Object.defineProperty(globalThis, 'indexedDB', originalDescriptor);
            else delete (globalThis as Record<string, unknown>).indexedDB;
        }

        // Open throws synchronously.
        const throwOpen = createFakeIndexedDb({throwOpen: new Error('open blocked')});
        const throwOpenCache = createPersistentRenderCache({indexedDB: throwOpen.factory});
        expect(await throwOpenCache.get('k')).toBeUndefined();
        expect(await throwOpenCache.put('k', payload)).toBe(false);

        // Open fails asynchronously (with Error and with null error).
        const failOpen = createFakeIndexedDb({failOpen: new Error('open failed')});
        const failOpenCache = createPersistentRenderCache({indexedDB: failOpen.factory});
        expect(await failOpenCache.delete('k')).toBe(false);
        expect(await failOpenCache.clear()).toBe(false);
        const failOpenNull = createFakeIndexedDb({failOpenNullError: true});
        expect(await createPersistentRenderCache({indexedDB: failOpenNull.factory}).get('k')).toBeUndefined();

        // Request/cursor/tx errors with both explicit and null error objects.
        const failGet = createFakeIndexedDb({failGet: new Error('get err')});
        expect(await createPersistentRenderCache({indexedDB: failGet.factory}).get('k')).toBeUndefined();
        const failGetNull = createFakeIndexedDb({failGetNullError: true});
        expect(await createPersistentRenderCache({indexedDB: failGetNull.factory}).get('k')).toBeUndefined();

        const failCursor = createFakeIndexedDb({failCursor: new Error('cursor err')});
        expect(await createPersistentRenderCache({indexedDB: failCursor.factory}).put('k', payload)).toBe(false);
        const failCursorNull = createFakeIndexedDb({failCursorNullError: true});
        expect(await createPersistentRenderCache({indexedDB: failCursorNull.factory}).put('k', payload)).toBe(false);

        const failTx = createFakeIndexedDb({failTx: new Error('tx err')});
        expect(await createPersistentRenderCache({indexedDB: failTx.factory}).put('k', payload)).toBe(false);
        const failTxNull = createFakeIndexedDb({failTxNullError: true});
        expect(await createPersistentRenderCache({indexedDB: failTxNull.factory}).delete('k')).toBe(false);

        const abortTx = createFakeIndexedDb({abortTx: new Error('abort err')});
        expect(await createPersistentRenderCache({indexedDB: abortTx.factory}).clear()).toBe(false);
        const abortTxNull = createFakeIndexedDb({abortTxNullError: true});
        expect(await createPersistentRenderCache({indexedDB: abortTxNull.factory}).clear()).toBe(false);

        // QuotaExceededError on put (both sync throw and async abort).
        const syncQuota = createFakeIndexedDb({throwOnPut: Object.assign(new Error('quota'), {name: 'QuotaExceededError'})});
        expect(await createPersistentRenderCache({indexedDB: syncQuota.factory}).put('k', payload)).toBe(false);
        const asyncQuota = createFakeIndexedDb({abortOnPut: true});
        expect(await createPersistentRenderCache({indexedDB: asyncQuota.factory}).put('k', payload)).toBe(false);
    });
});

describe('runtimeCache L3 persistent render plan bridge', () => {
    beforeEach(() => {
        Object.assign(rawConfig, {
            useCache: true,
            from: 'en',
            to: 'zh-Hans',
            service: 'google',
            imageTranslationService: '',
            glossaryEnabled: false,
            glossaryLibraries: [],
            featureModels: undefined,
            model: {},
            customModel: {},
        });
        clearMangaCache();
    });

    afterEach(() => {
        vi.restoreAllMocks();
        clearMangaCache();
    });

    it('stores, serves L1 hits without L3 reads, hydrates L1 on L3 hits, and clears safely', async () => {
        const fake = createFakeIndexedDb();
        const l3 = createPersistentRenderCache({indexedDB: fake.factory});
        const getSpy = vi.spyOn(l3, 'get');
        const putSpy = vi.spyOn(l3, 'put');
        const url = 'https://example.test/hero.png#section';
        const payload = makePayload({
            unchangedReason: 'same-target-language',
            retryWhenSegmentationReady: true,
        });

        // Disabled cache / ephemeral blob URLs short-circuit cleanly.
        rawConfig.useCache = false;
        expect(await storePersistentRenderPlan(url, payload, {cache: l3})).toBe(false);
        expect(await lookupPersistentRenderPlan(url, 'cfg-1', {cache: l3})).toBeUndefined();
        rawConfig.useCache = true;
        expect(await storePersistentRenderPlan('blob:https://example.test/tmp', payload, {cache: l3})).toBe(false);
        expect(await lookupPersistentRenderPlan('blob:https://example.test/tmp', 'cfg-1', {cache: l3})).toBeUndefined();

        // Store with default config branches: model fallback -> customModel -> featureModel -> empty.
        expect(await storePersistentRenderPlan(url, makePayload(), {cache: l3})).toBe(true);
        rawConfig.model = {google: 'g-default'};
        expect(await storePersistentRenderPlan(url, makePayload(), {cache: l3})).toBe(true);
        rawConfig.customModel = {google: 'g-custom'};
        expect(await storePersistentRenderPlan(url, makePayload(), {cache: l3})).toBe(true);
        rawConfig.imageTranslationService = 'openai';
        rawConfig.featureModels = {image: {openai: 'gpt-img'}};
        rawConfig.glossaryLibraries = 'invalid-non-array';
        expect(await storePersistentRenderPlan(url, payload, {cache: l3})).toBe(true);

        // L3 miss returns undefined.
        expect(await lookupPersistentRenderPlan('https://example.test/miss.png', 'cfg-1', {cache: l3})).toBeUndefined();

        // L3 hit hydrates L1 and ignores per-tab configId difference on lookup.
        const hydrated = await lookupPersistentRenderPlan(url, 'tab-2-config', {cache: l3});
        expect(hydrated?.renderPlan).toEqual(payload.renderPlan);
        expect(hydrated?.unchangedReason).toBe('same-target-language');
        expect(hydrated?.retryWhenSegmentationReady).toBe(true);
        expect(getCachedRenderPlan(url, 'tab-2-config')).toBeDefined();

        // Subsequent lookup hits L1 synchronously without calling L3 again.
        const callsBefore = getSpy.mock.calls.length;
        expect(await lookupPersistentRenderPlan(url, 'tab-2-config', {cache: l3})).toEqual(hydrated);
        expect(getSpy.mock.calls.length).toBe(callsBefore);

        // Explicit key overrides work across default singleton path and custom cache.
        const keyOverrides = {sourceLang: 'ja', targetLang: 'en', service: 'deepl', model: 'pro', glossaryRevision: 'g1', schemaVersion: 2};
        expect(await storePersistentRenderPlan('https://example.test/override.png', makePayload(), {key: keyOverrides, cache: l3})).toBe(true);
        expect((await lookupPersistentRenderPlan('https://example.test/override.png', 'cfg-ov', {key: keyOverrides, cache: l3}))?.renderPlan)
            .toEqual(payload.renderPlan);

        // Default singleton fallback when options.cache is omitted (no indexedDB in Node -> graceful false/undefined).
        const originalIdb = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
        Object.defineProperty(globalThis, 'indexedDB', {configurable: true, value: undefined});
        try {
            expect(await storePersistentRenderPlan('https://example.test/default.png', makePayload())).toBe(false);
            expect(await lookupPersistentRenderPlan('https://example.test/default.png', 'cfg-def')).toBeUndefined();
            expect(await clearPersistentRenderPlanCache()).toBe(false);
        } finally {
            if (originalIdb) Object.defineProperty(globalThis, 'indexedDB', originalIdb);
            else delete (globalThis as Record<string, unknown>).indexedDB;
        }

        // Disable cache mid-flight during L3 get.
        const deferredCache: PersistentRenderCache = {
            get: async () => {
                rawConfig.useCache = false;
                return makePayload();
            },
            put: async () => true,
            delete: async () => true,
            clear: async () => true,
        };
        expect(await lookupPersistentRenderPlan('https://example.test/midflight.png', 'cfg-m', {cache: deferredCache})).toBeUndefined();
        rawConfig.useCache = true;

        // Throwing/rejecting custom cache adapters never throw out of bridge helpers.
        const rejectingCache: PersistentRenderCache = {
            get: async () => { throw new Error('get boom'); },
            put: async () => { throw new Error('put boom'); },
            delete: async () => { throw new Error('del boom'); },
            clear: async () => { throw new Error('clear boom'); },
        };
        const syncThrowClearCache: PersistentRenderCache = {
            get: async () => undefined,
            put: async () => false,
            delete: async () => false,
            clear: () => { throw new Error('sync clear boom'); },
        };
        expect(await lookupPersistentRenderPlan('https://example.test/err.png', 'cfg-e', {cache: rejectingCache})).toBeUndefined();
        expect(await storePersistentRenderPlan('https://example.test/err.png', makePayload(), {cache: rejectingCache})).toBe(false);
        expect(await clearPersistentRenderPlanCache(rejectingCache)).toBe(false);
        expect(await clearPersistentRenderPlanCache(syncThrowClearCache)).toBe(false);

        // clearMangaCache clears L1 without wiping cross-session L3 storage.
        saveCachedRenderPlan('https://example.test/l1.png', 'cfg-l1', makePayload());
        const singletonClearSpy = vi.spyOn(persistentRenderCache, 'clear').mockRejectedValueOnce(new Error('idb gone'));
        expect(() => clearMangaCache()).not.toThrow();
        expect(singletonClearSpy).not.toHaveBeenCalled();
        expect(getCachedRenderPlan('https://example.test/l1.png', 'cfg-l1')).toBeUndefined();
        expect(await clearPersistentRenderPlanCache()).toBe(false);
        expect(singletonClearSpy).toHaveBeenCalledTimes(1);
        await Promise.resolve();
        expect(putSpy).toHaveBeenCalled();
    });
});
