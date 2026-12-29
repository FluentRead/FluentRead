import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {createCachedJapaneseBuilder} from '@/src/features/video-subtitle/reading/cachedJapaneseTokenizer';
import {createJapaneseRomanizer} from '@/src/features/video-subtitle/reading/japanese';

afterEach(() => vi.restoreAllMocks());

const bytesFromPackage = async (url: string): Promise<ArrayBuffer> => {
    const name = url.slice(url.lastIndexOf('/') + 1);
    const bytes = await readFile(resolve('node_modules/@faanau/kuromoji/dict', name));
    return Uint8Array.from(bytes).buffer;
};

describe('cached Japanese dictionary integration', () => {
    it('runs the unchanged tokenizer using compressed data read through the cache port without network', async () => {
        const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
        const read = vi.fn(bytesFromPackage);
        const romanize = createJapaneseRomanizer(createCachedJapaneseBuilder(read));
        expect(await romanize('私は学校へ行きます。', 'chrome-extension://test/reading-data/')).toBe('watashi wa gakkō e ikimasu.');
        expect(await romanize('東京大学で日本語を学ぶ。', 'chrome-extension://test/reading-data/')).toBe('tōkyōdaigaku de nihongo o manabu.');
        expect(read).toHaveBeenCalledTimes(12);
        expect(new Set(read.mock.calls.map(([url]) => url.split('/').at(-1))).size).toBe(12);
        expect(network).not.toHaveBeenCalled();
    });

    it('propagates an unavailable dictionary and can retry without changing the local tokenizer algorithm', async () => {
        let unavailable = true;
        const read = vi.fn(async (url: string) => {
            if (unavailable) throw new Error('download unavailable');
            return bytesFromPackage(url);
        });
        const romanize = createJapaneseRomanizer(createCachedJapaneseBuilder(read));
        await expect(romanize('猫', 'cache/')).rejects.toThrow('download unavailable');
        unavailable = false;
        await expect(romanize('猫', 'cache/')).resolves.toBe('neko');
    });

    it('rejects data which cannot be decompressed and retries the same fixed reading request', async () => {
        const inflate = vi.fn().mockRejectedValueOnce(new Error('gzip invalid'))
            .mockImplementation(async (bytes: ArrayBuffer) => new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
        const romanize = createJapaneseRomanizer(createCachedJapaneseBuilder(bytesFromPackage, inflate));
        await expect(romanize('猫', 'cache/')).rejects.toThrow('gzip invalid');
        await expect(romanize('猫', 'cache/')).resolves.toBe('neko');
    });

    it.each([new Error('tokenizer rejected dictionary'), 'unexpected tokenizer failure'])(
        'settles initialization when the tokenizer constructor fails (%s)', async failure => {
            vi.resetModules();
            vi.doMock('@faanau/kuromoji/src/Tokenizer', () => ({default: class {constructor() {throw failure;}}}));
            try {
                const {createCachedJapaneseBuilder: createBuilder} = await import('@/src/features/video-subtitle/reading/cachedJapaneseTokenizer');
                const builder = createBuilder(bytesFromPackage);
                const initialized = new Promise((resolve, reject) => builder({dicPath: 'cache/'}).build((error, value) => error ? reject(error) : resolve(value)));
                await expect(initialized).rejects.toThrow(failure instanceof Error ? failure.message : 'failed to initialize');
            } finally {
                vi.doUnmock('@faanau/kuromoji/src/Tokenizer');
                vi.resetModules();
            }
        },
    );

    it('evicts corrupt cached .dat buffers and retries once with fresh decompression', async () => {
        vi.resetModules();
        let buildCount = 0;
        vi.doMock('@faanau/kuromoji/src/Tokenizer', () => ({
            default: class {
                constructor() {
                    buildCount += 1;
                    if (buildCount === 1) throw new Error('corrupt cached dictionary');
                }
            },
        }));
        try {
            const {createCachedJapaneseBuilder: createBuilder} = await import('@/src/features/video-subtitle/reading/cachedJapaneseTokenizer');
            const {JAPANESE_DICTIONARY_VERSION} = await import('@/src/features/video-subtitle/reading/japaneseDictionary');
            const deleted: string[] = [];
            const backing = new Map<string, ArrayBuffer>();
            const corruptKey = `${JAPANESE_DICTIONARY_VERSION}:cc.dat.gz`;
            backing.set(corruptKey, new Uint8Array([0xff, 0x00]).buffer);
            const cache = {
                get: vi.fn(async (key: string) => backing.get(key) ?? null),
                put: vi.fn(async (key: string, bytes: ArrayBuffer) => { backing.set(key, bytes); }),
                delete: vi.fn(async (key: string) => { deleted.push(key); backing.delete(key); }),
                close: vi.fn(),
            };
            const builder = createBuilder(bytesFromPackage, undefined, cache);
            const result = await new Promise((resolve, reject) =>
                builder({dicPath: 'cache/'}).build((error, value) => (error ? reject(error) : resolve(value))),
            );
            expect(result).toBeDefined();
            expect(buildCount).toBe(2);
            expect(cache.delete).toHaveBeenCalledWith(corruptKey);
            expect(deleted).toContain(corruptKey);
            expect(cache.close).toHaveBeenCalledTimes(1);
        } finally {
            vi.doUnmock('@faanau/kuromoji/src/Tokenizer');
            vi.resetModules();
        }
    });

    it('batches .dat reads via getMany in a single readonly IndexedDB transaction and handles faults cleanly', async () => {
        const {createIdbDecompressedDictionaryCache} = await import('@/src/features/video-subtitle/reading/cachedJapaneseTokenizer');
        const emptyCache = createIdbDecompressedDictionaryCache('fluentread-kuromoji-dat-test-empty');
        expect(await emptyCache.getMany!([])).toEqual(new Map());

        const originalIdb = globalThis.indexedDB;
        try {
            // No IndexedDB -> empty Map.
            Object.defineProperty(globalThis, 'indexedDB', {configurable: true, value: undefined});
            const noIdb = createIdbDecompressedDictionaryCache('fluentread-kuromoji-dat-test-none');
            expect(await noIdb.getMany!(['a'])).toEqual(new Map());

            // Single readonly transaction reads hits, skips empty/error entries.
            const bufA = new Uint8Array([1, 2, 3]).buffer;
            const bufEmpty = new ArrayBuffer(0);
            const txCalls: string[] = [];
            let throwTx = false;
            const fakeDb = {
                objectStoreNames: {contains: () => true},
                createObjectStore: vi.fn(),
                close: vi.fn(),
                onversionchange: null as (() => void) | null,
                transaction: (_store: string, mode: string) => {
                    txCalls.push(mode);
                    if (throwTx) throw new Error('tx failed');
                    const tx = {
                        oncomplete: null as (() => void) | null,
                        onerror: null as (() => void) | null,
                        onabort: null as (() => void) | null,
                        objectStore: () => ({
                            get: (key: string) => {
                                const req: {result?: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null} = {
                                    onsuccess: null,
                                    onerror: null,
                                };
                                queueMicrotask(() => {
                                    if (key === 'err') req.onerror?.();
                                    else if (key === 'a') { req.result = bufA; req.onsuccess?.(); }
                                    else if (key === 'empty') { req.result = bufEmpty; req.onsuccess?.(); }
                                    else { req.result = undefined; req.onsuccess?.(); }
                                });
                                return req;
                            },
                        }),
                    };
                    return tx;
                },
            };
            Object.defineProperty(globalThis, 'indexedDB', {
                configurable: true,
                value: {
                    open: () => {
                        const req: {result?: unknown; onupgradeneeded: (() => void) | null; onsuccess: (() => void) | null; onerror: (() => void) | null; onblocked: (() => void) | null} = {
                            result: fakeDb,
                            onupgradeneeded: null,
                            onsuccess: null,
                            onerror: null,
                            onblocked: null,
                        };
                        queueMicrotask(() => req.onsuccess?.());
                        return req;
                    },
                },
            });
            const idbCache = createIdbDecompressedDictionaryCache('fluentread-kuromoji-dat-test-ok');
            const hits = await idbCache.getMany!(['a', 'empty', 'miss', 'err']);
            expect(txCalls).toEqual(['readonly']);
            expect(hits.size).toBe(1);
            expect(hits.get('a')).toBe(bufA);

            // Only-error batch and multi-key error-before-success settle cleanly; tx.onabort firing before/after req completion settles once.
            expect(await idbCache.getMany!(['err'])).toEqual(new Map());
            const errThenOk = await idbCache.getMany!(['err', 'a']);
            expect(errThenOk.get('a')).toBe(bufA);
            let fireAbort!: () => void;
            const origTx = fakeDb.transaction;
            fakeDb.transaction = (_store: string, mode: string) => {
                txCalls.push(mode);
                const tx = {
                    oncomplete: null as (() => void) | null,
                    onerror: null as (() => void) | null,
                    onabort: null as (() => void) | null,
                    objectStore: () => ({
                        get: () => {
                            const req: {result?: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null} = {onsuccess: null, onerror: null};
                            queueMicrotask(() => { fireAbort(); req.onsuccess?.(); });
                            return req;
                        },
                    }),
                };
                fireAbort = () => { tx.onabort?.(); tx.oncomplete?.(); };
                return tx;
            };
            expect(await idbCache.getMany!(['a'])).toEqual(new Map());
            fakeDb.transaction = origTx;

            throwTx = true;
            expect(await idbCache.getMany!(['a'])).toEqual(new Map());
            idbCache.close?.();
        } finally {
            Object.defineProperty(globalThis, 'indexedDB', {configurable: true, value: originalIdb});
        }

        // Builder uses getMany once and falls back cleanly when getMany rejects.
        const {createCachedJapaneseBuilder: createBuilder} = await import('@/src/features/video-subtitle/reading/cachedJapaneseTokenizer');
        const getManyReject = vi.fn(async () => { throw new Error('idb boom'); });
        const fallbackCache = {
            get: vi.fn(async () => null),
            getMany: getManyReject,
            put: vi.fn(async () => undefined),
            close: vi.fn(),
        };
        const romanize = createJapaneseRomanizer(createBuilder(bytesFromPackage, undefined, fallbackCache));
        expect(await romanize('猫', 'cache/')).toBe('neko');
        expect(getManyReject).toHaveBeenCalledTimes(1);
    });
});
