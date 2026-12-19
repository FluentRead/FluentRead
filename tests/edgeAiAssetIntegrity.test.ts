import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    AssetIntegrityError,
    computeSha256Hex,
    fetchVerifiedEdgeAsset,
    normalizeSha256Hex,
    verifyAssetSha256,
    type EdgeAssetCachePort,
} from '@/src/services/edge-ai/assetIntegrity';
import {createEdgeAiResourceHub, type EdgeResourceHubAdapters} from '@/src/services/edge-ai/resourceHub';

const encoder = new TextEncoder();
const HELLO_BYTES = encoder.encode('fluentread-edge-model-payload');
const CORRUPTED_BYTES = encoder.encode('corrupted-edge-model-payload!');

function createMemoryCache(): EdgeAssetCachePort & {
    readonly store: Map<string, {data: ArrayBuffer | ArrayBufferView; sha256: string}>;
    readonly getSpy: ReturnType<typeof vi.fn>;
    readonly putSpy: ReturnType<typeof vi.fn>;
    readonly deleteSpy: ReturnType<typeof vi.fn>;
} {
    const store = new Map<string, {data: ArrayBuffer | ArrayBufferView; sha256: string}>();
    const getSpy = vi.fn(async (key: string) => store.get(key)?.data ?? null);
    const putSpy = vi.fn(async (key: string, data: ArrayBuffer | ArrayBufferView, sha256: string) => {
        store.set(key, {data, sha256});
    });
    const deleteSpy = vi.fn(async (key: string) => {
        store.delete(key);
    });
    return {store, getSpy, putSpy, deleteSpy, get: getSpy, put: putSpy, delete: deleteSpy};
}

function createHubAdapters(
    overrides: Partial<EdgeResourceHubAdapters> = {},
): EdgeResourceHubAdapters {
    return {
        now: () => 1_700_000_000_000,
        probeHardware: vi.fn(async () => ({
            webgpu: true,
            webgpuF16: false,
            wasmSimd: true,
            wasmJspi: false,
            wasmMemory64: false,
            sharedArrayBuffer: false,
            crossOriginIsolated: false,
            deviceMemoryGb: 8,
            hardwareConcurrency: 8,
            recommendedThreads: 4,
            browserTranslationApi: false,
            probedAt: 1_700_000_000_000,
        })),
        estimateStorage: vi.fn(async () => ({usage: 1024, quota: 1024 * 1024})),
        probeMirrors: vi.fn(async () => []),
        getCachedMirrors: vi.fn(() => []),
        readMirrorPreference: vi.fn(async () => ({preference: 'auto', customMirrorUrl: ''})),
        writeMirrorPreference: vi.fn(async () => undefined),
        engines: {
            localTranslation: {
                list: vi.fn(async () => []),
                prepare: vi.fn(async () => undefined),
                pause: vi.fn(async () => undefined),
                remove: vi.fn(async () => undefined),
            },
            localOcr: {
                list: vi.fn(async () => []),
                remove: vi.fn(async () => undefined),
            },
            localTts: {
                list: vi.fn(async () => []),
                prepare: vi.fn(async () => undefined),
                cancel: vi.fn(async () => undefined),
                remove: vi.fn(async () => undefined),
            },
            localAsr: {
                list: vi.fn(async () => []),
                prepare: vi.fn(async () => undefined),
                cancel: vi.fn(async () => undefined),
                remove: vi.fn(async () => undefined),
            },
        },
        ...overrides,
    };
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('edge-ai SHA-256 asset integrity verification', () => {
    it('normalizes valid SHA-256 hex strings with optional prefixes and rejects malformed hashes', () => {
        const raw = 'A'.repeat(64);
        expect(normalizeSha256Hex(`  ${raw}  `)).toBe('a'.repeat(64));
        expect(normalizeSha256Hex(`sha256:${raw}`)).toBe('a'.repeat(64));
        expect(normalizeSha256Hex(`SHA256-${raw}`)).toBe('a'.repeat(64));

        expect(() => normalizeSha256Hex('deadbeef')).toThrow(RangeError);
        expect(() => normalizeSha256Hex('z'.repeat(64))).toThrow('INVALID_SHA256_HEX');
    });

    it('computes identical SHA-256 digests for ArrayBuffer and sliced ArrayBufferView inputs', async () => {
        const padded = new Uint8Array(HELLO_BYTES.byteLength + 6);
        padded.set(HELLO_BYTES, 3);
        const subView = padded.subarray(3, 3 + HELLO_BYTES.byteLength);

        const fromBuffer = await computeSha256Hex(HELLO_BYTES.buffer.slice(0));
        const fromSubView = await computeSha256Hex(subView);
        const shared = new SharedArrayBuffer(HELLO_BYTES.byteLength);
        const sharedView = new Uint8Array(shared);
        sharedView.set(HELLO_BYTES);
        const fromSharedView = await computeSha256Hex(sharedView);
        expect(fromBuffer).toMatch(/^[0-9a-f]{64}$/);
        expect(fromSubView).toBe(fromBuffer);
        expect(fromSharedView).toBe(fromBuffer);
    });

    it('throws WEBCRYPTO_UNAVAILABLE when crypto.subtle is unavailable', async () => {
        vi.stubGlobal('crypto', undefined);
        await expect(computeSha256Hex(HELLO_BYTES)).rejects.toThrow('WEBCRYPTO_UNAVAILABLE');
    });

    it('verifies matching SHA-256, skips enforcement when expectedSha256 is omitted, and throws AssetIntegrityError on mismatch', async () => {
        const expected = await computeSha256Hex(HELLO_BYTES);

        await expect(verifyAssetSha256('model.onnx', HELLO_BYTES)).resolves.toEqual({
            verified: false,
            sha256: expected,
        });
        await expect(verifyAssetSha256('model.onnx', HELLO_BYTES, '   ')).resolves.toEqual({
            verified: false,
            sha256: expected,
        });
        await expect(verifyAssetSha256('model.onnx', HELLO_BYTES, `sha256:${expected.toUpperCase()}`)).resolves.toEqual({
            verified: true,
            sha256: expected,
        });

        const wrongHash = '0'.repeat(64);
        await expect(verifyAssetSha256('model.onnx', HELLO_BYTES, wrongHash)).rejects.toMatchObject({
            name: 'AssetIntegrityError',
            code: 'EDGE_AI_ASSET_INTEGRITY_MISMATCH',
            assetId: 'model.onnx',
            expectedSha256: wrongHash,
            actualSha256: expected,
        });
    });

    it('fetches without cache, caches verified downloads, and refuses to cache corrupted network payloads', async () => {
        const expected = await computeSha256Hex(HELLO_BYTES);

        const noCacheResult = await fetchVerifiedEdgeAsset({
            assetId: 'whisper.onnx',
            expectedSha256: expected,
            fetchAsset: async () => HELLO_BYTES,
        });
        expect(noCacheResult).toEqual({
            data: HELLO_BYTES,
            sha256: expected,
            verified: true,
            source: 'network',
            evictedCorruptedCache: false,
        });

        const cache = createMemoryCache();
        const fetchAsset = vi.fn(async () => HELLO_BYTES);
        const first = await fetchVerifiedEdgeAsset({
            assetId: 'opus.onnx',
            expectedSha256: expected,
            cache,
            fetchAsset,
        });
        expect(first.source).toBe('network');
        expect(cache.putSpy).toHaveBeenCalledOnce();

        // Second call hits cache and avoids network fetch
        const second = await fetchVerifiedEdgeAsset({
            assetId: 'opus.onnx',
            expectedSha256: expected,
            cache,
            fetchAsset,
        });
        expect(second).toEqual({
            data: HELLO_BYTES,
            sha256: expected,
            verified: true,
            source: 'cache',
            evictedCorruptedCache: false,
        });
        expect(fetchAsset).toHaveBeenCalledOnce();

        // Corrupted network download throws AssetIntegrityError before cache.put
        const freshCache = createMemoryCache();
        await expect(fetchVerifiedEdgeAsset({
            assetId: 'bad.onnx',
            expectedSha256: expected,
            cache: freshCache,
            fetchAsset: async () => CORRUPTED_BYTES,
        })).rejects.toBeInstanceOf(AssetIntegrityError);
        expect(freshCache.putSpy).not.toHaveBeenCalled();
    });

    it('automatically evicts corrupted cached entries, notifies callback, and re-fetches verified bytes', async () => {
        const expected = await computeSha256Hex(HELLO_BYTES);
        const corruptedHash = await computeSha256Hex(CORRUPTED_BYTES);
        const cache = createMemoryCache();
        await cache.put('cache://kokoro/model.onnx', CORRUPTED_BYTES, corruptedHash);
        cache.putSpy.mockClear();

        const onCorruptedCacheEvicted = vi.fn();
        const fetchAsset = vi.fn(async () => HELLO_BYTES);
        const healed = await fetchVerifiedEdgeAsset({
            assetId: 'kokoro/model.onnx',
            cacheKey: 'cache://kokoro/model.onnx',
            expectedSha256: expected,
            cache,
            fetchAsset,
            onCorruptedCacheEvicted,
        });

        expect(cache.deleteSpy).toHaveBeenCalledWith('cache://kokoro/model.onnx');
        expect(onCorruptedCacheEvicted).toHaveBeenCalledWith({
            assetId: 'kokoro/model.onnx',
            cacheKey: 'cache://kokoro/model.onnx',
            expectedSha256: expected,
            actualSha256: corruptedHash,
        });
        expect(fetchAsset).toHaveBeenCalledOnce();
        expect(cache.putSpy).toHaveBeenCalledWith('cache://kokoro/model.onnx', HELLO_BYTES, expected);
        expect(healed).toEqual({
            data: HELLO_BYTES,
            sha256: expected,
            verified: true,
            source: 'network',
            evictedCorruptedCache: true,
        });
    });

    it('re-throws non-integrity errors on cached entries without evicting cache', async () => {
        const cache = createMemoryCache();
        await cache.put('bad-hash-asset', HELLO_BYTES, 'cached');
        const fetchAsset = vi.fn(async () => HELLO_BYTES);

        await expect(fetchVerifiedEdgeAsset({
            assetId: 'bad-hash-asset',
            expectedSha256: 'not-a-valid-sha256',
            cache,
            fetchAsset,
        })).rejects.toThrow('INVALID_SHA256_HEX');
        expect(cache.deleteSpy).not.toHaveBeenCalled();
        expect(fetchAsset).not.toHaveBeenCalled();
    });

    it('wires SHA-256 verification into EdgeAiResourceHub verifyAsset and prepare action', async () => {
        const expected = await computeSha256Hex(HELLO_BYTES);
        const cache = createMemoryCache();
        const resolveModelAssets = vi.fn()
            .mockResolvedValueOnce([
                {
                    assetId: 'opus-en-zh/encoder.onnx',
                    expectedSha256: expected,
                    cache,
                    fetchAsset: async () => HELLO_BYTES,
                },
            ])
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce([
                {
                    assetId: 'opus-en-zh/corrupted.onnx',
                    expectedSha256: expected,
                    cache,
                    fetchAsset: async () => CORRUPTED_BYTES,
                },
            ]);
        const adapters = createHubAdapters({resolveModelAssets});
        const hub = createEdgeAiResourceHub(adapters);

        const direct = await hub.verifyAsset({
            assetId: 'direct.wasm',
            expectedSha256: expected,
            fetchAsset: async () => HELLO_BYTES,
        });
        expect(direct.verified).toBe(true);

        await hub.runAction({engine: 'local-translation', modelId: 'opus-en-zh', action: 'prepare'});
        expect(resolveModelAssets).toHaveBeenCalledWith('local-translation', 'opus-en-zh');
        expect(cache.store.has('opus-en-zh/encoder.onnx')).toBe(true);
        expect(adapters.engines.localTranslation.prepare).toHaveBeenCalledTimes(1);

        // Null manifest is safely ignored
        await hub.runAction({engine: 'local-translation', modelId: 'opus-en-zh', action: 'prepare'});
        expect(adapters.engines.localTranslation.prepare).toHaveBeenCalledTimes(2);

        // Corrupted asset blocks prepare before engine prepare runs
        await expect(
            hub.runAction({engine: 'local-translation', modelId: 'opus-en-zh', action: 'prepare'}),
        ).rejects.toBeInstanceOf(AssetIntegrityError);
        expect(adapters.engines.localTranslation.prepare).toHaveBeenCalledTimes(2);
    });
});
