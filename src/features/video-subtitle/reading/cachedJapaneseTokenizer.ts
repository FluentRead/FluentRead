/**
 * @file src/features/video-subtitle/reading/cachedJapaneseTokenizer.ts
 * 文件职责：将日语分词器的字典读取绑定到固定版本、经过完整性校验的本机下载缓存，并持久化已解压的 `.dat` 缓冲以加速冷启动。
 * 主要内容：复用 kuromoji 的原有二进制词典装配和分词算法，首次解压 gzip 后将原始 `.dat` ArrayBuffer 写入 IndexedDB 版本化缓存，后续冷启动直接读取免去 12 份词典重复解压；IndexedDB 不可用或配额不足时透明回退在线解压。
 * 模块边界：不修改第三方包、不执行下载代码、不接受页面提供的下载来源；压缩词典下载和完整性校验由 japaneseDictionary 管理。
 */
import DictionaryLoader from '@faanau/kuromoji/src/loader/DictionaryLoader';
import Tokenizer from '@faanau/kuromoji/src/Tokenizer';
import {JAPANESE_DICTIONARY_VERSION, readJapaneseDictionaryFile} from './japaneseDictionary';
import type {BuildTokenizer} from './japaneseTypes';

const DECOMPRESSED_CACHE_PREFIX = 'fluentread-kuromoji-dat-';
const DECOMPRESSED_CACHE_DB = `${DECOMPRESSED_CACHE_PREFIX}${JAPANESE_DICTIONARY_VERSION}`;
const DECOMPRESSED_CACHE_STORE = 'files';

export interface DecompressedDictionaryCache {
    get(key: string): Promise<ArrayBuffer | null>;
    getMany?(keys: readonly string[]): Promise<Map<string, ArrayBuffer>>;
    put(key: string, bytes: ArrayBuffer): Promise<void>;
    delete?(key: string): Promise<void>;
    close?(): void;
}

async function decompressDictionary(bytes: ArrayBuffer): Promise<ArrayBuffer> {
    const body = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Response(body).arrayBuffer();
}

function normalizeDictionaryKey(url: string): string {
    return `${JAPANESE_DICTIONARY_VERSION}:${url.slice(url.lastIndexOf('/') + 1)}`;
}

function evictStaleDictionaryDatabases(currentDbName: string): void {
    if (!currentDbName.startsWith(DECOMPRESSED_CACHE_PREFIX) || typeof indexedDB === 'undefined' || typeof indexedDB.databases !== 'function') {
        return;
    }
    void indexedDB.databases().then((databases) => {
        for (const info of databases) {
            if (info.name && info.name.startsWith(DECOMPRESSED_CACHE_PREFIX) && info.name !== currentDbName) {
                indexedDB.deleteDatabase(info.name);
            }
        }
    }).catch(() => undefined);
}

/** 创建基于 IndexedDB 的已解压 Kuromoji `.dat` 缓存；不可用或写入受限时静默回退，关闭后释放连接并清理旧版本库。 */
export function createIdbDecompressedDictionaryCache(dbName: string = DECOMPRESSED_CACHE_DB): DecompressedDictionaryCache {
    let dbPromise: Promise<IDBDatabase | null> | null = null;
    let openDbInstance: IDBDatabase | null = null;
    let pendingOps = 0;
    let closeRequested = false;
    let evicted = false;

    const closeNow = (): void => {
        const db = openDbInstance;
        openDbInstance = null;
        dbPromise = null;
        closeRequested = false;
        db?.close?.();
    };

    const finishOp = (): void => {
        pendingOps -= 1;
        if (closeRequested && pendingOps === 0) closeNow();
    };

    const openDb = (): Promise<IDBDatabase | null> => {
        if (dbPromise) return dbPromise;
        if (typeof indexedDB === 'undefined') {
            dbPromise = Promise.resolve(null);
            return dbPromise;
        }
        if (!evicted) {
            evicted = true;
            evictStaleDictionaryDatabases(dbName);
        }
        let failedSync = false;
        const opening = new Promise<IDBDatabase | null>((resolve) => {
            try {
                const request = indexedDB.open(dbName, 1);
                request.onupgradeneeded = () => {
                    const db = request.result;
                    if (!db.objectStoreNames.contains(DECOMPRESSED_CACHE_STORE)) {
                        db.createObjectStore(DECOMPRESSED_CACHE_STORE);
                    }
                };
                request.onsuccess = () => {
                    const db = request.result;
                    openDbInstance = db;
                    db.onversionchange = () => {
                        if (openDbInstance === db) closeNow();
                    };
                    resolve(db);
                };
                request.onerror = () => {
                    dbPromise = null;
                    resolve(null);
                };
                request.onblocked = () => {
                    dbPromise = null;
                    resolve(null);
                };
            } catch {
                failedSync = true;
                resolve(null);
            }
        });
        dbPromise = failedSync ? null : opening;
        return opening;
    };

    return {
        async get(key: string): Promise<ArrayBuffer | null> {
            pendingOps += 1;
            try {
                const db = await openDb();
                if (!db) return null;
                return await new Promise<ArrayBuffer | null>((resolve) => {
                    try {
                        const req = db.transaction(DECOMPRESSED_CACHE_STORE, 'readonly').objectStore(DECOMPRESSED_CACHE_STORE).get(key);
                        req.onsuccess = () => resolve(req.result instanceof ArrayBuffer && req.result.byteLength > 0 ? req.result : null);
                        req.onerror = () => resolve(null);
                    } catch {
                        resolve(null);
                    }
                });
            } finally {
                finishOp();
            }
        },
        async getMany(keys: readonly string[]): Promise<Map<string, ArrayBuffer>> {
            const results = new Map<string, ArrayBuffer>();
            if (keys.length === 0) return results;
            pendingOps += 1;
            try {
                const db = await openDb();
                if (!db) return results;
                return await new Promise<Map<string, ArrayBuffer>>((resolve) => {
                    try {
                        const tx = db.transaction(DECOMPRESSED_CACHE_STORE, 'readonly');
                        const store = tx.objectStore(DECOMPRESSED_CACHE_STORE);
                        let remaining = keys.length;
                        let settled = false;
                        const finish = () => {
                            if (settled) return;
                            settled = true;
                            resolve(results);
                        };
                        tx.oncomplete = finish;
                        tx.onerror = finish;
                        tx.onabort = finish;
                        for (const key of keys) {
                            const req = store.get(key);
                            req.onsuccess = () => {
                                if (req.result instanceof ArrayBuffer && req.result.byteLength > 0) {
                                    results.set(key, req.result);
                                }
                                if (--remaining === 0) finish();
                            };
                            req.onerror = () => {
                                if (--remaining === 0) finish();
                            };
                        }
                    } catch {
                        resolve(results);
                    }
                });
            } finally {
                finishOp();
            }
        },
        async put(key: string, bytes: ArrayBuffer): Promise<void> {
            pendingOps += 1;
            try {
                const db = await openDb();
                if (!db) return;
                await new Promise<void>((resolve) => {
                    try {
                        const req = db.transaction(DECOMPRESSED_CACHE_STORE, 'readwrite').objectStore(DECOMPRESSED_CACHE_STORE).put(bytes, key);
                        req.onsuccess = () => resolve();
                        req.onerror = () => resolve();
                    } catch {
                        resolve();
                    }
                });
            } finally {
                finishOp();
            }
        },
        async delete(key: string): Promise<void> {
            pendingOps += 1;
            try {
                const db = await openDb();
                if (!db) return;
                await new Promise<void>((resolve) => {
                    try {
                        const req = db.transaction(DECOMPRESSED_CACHE_STORE, 'readwrite').objectStore(DECOMPRESSED_CACHE_STORE).delete(key);
                        req.onsuccess = () => resolve();
                        req.onerror = () => resolve();
                    } catch {
                        resolve();
                    }
                });
            } finally {
                finishOp();
            }
        },
        close(): void {
            if (pendingOps > 0) {
                closeRequested = true;
                return;
            }
            closeNow();
        },
    };
}

export function createCachedJapaneseBuilder(
    read = readJapaneseDictionaryFile,
    decompress = decompressDictionary,
    decompressedCache: DecompressedDictionaryCache = createIdbDecompressedDictionaryCache(),
): BuildTokenizer {
    return ({dicPath}) => ({build(callback) {
        let retriedFromCache = false;
        const runBuild = (bypassCache: boolean) => {
            const usedCachedKeys = new Set<string>();
            let fetchFailed = false;
            const pendingBatch: Array<{key: string; resolve: (value: ArrayBuffer | null) => void}> = [];
            let batchScheduled = false;
            const readCachedEntry = (key: string): Promise<ArrayBuffer | null> => {
                if (!decompressedCache.getMany) {
                    return decompressedCache.get(key).catch(() => null);
                }
                return new Promise<ArrayBuffer | null>((resolve) => {
                    pendingBatch.push({key, resolve});
                    if (batchScheduled) return;
                    batchScheduled = true;
                    queueMicrotask(() => {
                        batchScheduled = false;
                        const waiters = pendingBatch.splice(0, pendingBatch.length);
                        const uniqueKeys = [...new Set(waiters.map(waiter => waiter.key))];
                        void decompressedCache.getMany!(uniqueKeys).then(
                            (hits) => {
                                for (const waiter of waiters) waiter.resolve(hits.get(waiter.key) ?? null);
                            },
                            () => {
                                for (const waiter of waiters) waiter.resolve(null);
                            },
                        );
                    });
                });
            };
            const loadEntry = async (url: string): Promise<ArrayBuffer> => {
                const key = normalizeDictionaryKey(url);
                if (!bypassCache) {
                    const cached = await readCachedEntry(key);
                    if (cached && cached.byteLength > 0) {
                        usedCachedKeys.add(key);
                        return cached;
                    }
                }
                try {
                    const compressed = await read(url);
                    const raw = await decompress(compressed);
                    void decompressedCache.put(key, raw).catch(() => undefined);
                    return raw;
                } catch (error) {
                    fetchFailed = true;
                    throw error;
                }
            };
            const finishFailure = (err: Error) => {
                if (!fetchFailed && !retriedFromCache && usedCachedKeys.size > 0) {
                    retriedFromCache = true;
                    void Promise.allSettled([...usedCachedKeys].map(key => decompressedCache.delete?.(key)))
                        .then(() => runBuild(true));
                    return;
                }
                decompressedCache.close?.();
                callback(err);
            };
            const loader = new DictionaryLoader(dicPath);
            loader.loadArrayBuffer = (url, done) => {
                void loadEntry(url).then(bytes => done(null, bytes), error => done(error));
            };
            loader.load((error, dictionary) => {
                if (error) {finishFailure(error); return;}
                try {
                    const tokenizer = new Tokenizer(dictionary);
                    decompressedCache.close?.();
                    callback(null, tokenizer);
                } catch (failure) {
                    finishFailure(failure instanceof Error ? failure : new Error('Japanese tokenizer failed to initialize'));
                }
            });
        };
        runBuild(false);
    }});
}

export const cachedJapaneseBuilder = createCachedJapaneseBuilder();
