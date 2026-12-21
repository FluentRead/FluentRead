import {describe, expect, it} from 'vitest';
import {
    BROWSER_SYNC_CHUNK_PREFIX,
    BROWSER_SYNC_MANIFEST_KEY,
    BROWSER_SYNC_MAX_CHUNKS,
    BROWSER_SYNC_MAX_ITEM_BYTES,
    BROWSER_SYNC_MAX_TOTAL_BYTES,
    BrowserSyncCodecError,
    browserSyncChunkKey,
    collectAllBrowserSyncKeys,
    collectStaleBrowserSyncChunkKeys,
    decodeBase64UrlToBytes,
    decodeBrowserSyncPayload,
    encodeBrowserSyncPayload,
    encodeBytesToBase64Url,
    estimateBrowserSyncQuota,
    measureBrowserSyncItemBytes,
    parseBrowserSyncManifest,
    sha256Hex,
} from '@/src/core/config/browserSyncCodec';

describe('浏览器原生同步编解码器 (browserSyncCodec)', () => {
    it('使用 gzip+b64url 压缩并按单键 <= 7400 字节切分，可完整往返并校验 SHA-256', async () => {
        // 生成真正高熵不可压缩随机字节以触发多分片（同时小于 92 KB 总上限）
        const randomBytes = new Uint8Array(12_000);
        crypto.getRandomValues(randomBytes);
        const payload = JSON.stringify({
            format: 'fluentread-drive-config',
            ciphertext: encodeBytesToBase64Url(randomBytes),
        });

        const encoded = await encodeBrowserSyncPayload(payload, {
            revision: 'rev-1',
            modifiedTime: '2026-12-04T12:00:00.000Z',
        });

        expect(encoded.manifest.version).toBe(1);
        expect(encoded.manifest.encoding).toBe('gzip+b64url');
        expect(encoded.chunkCount).toBeGreaterThan(1);
        expect(encoded.usedBytes).toBeLessThanOrEqual(BROWSER_SYNC_MAX_TOTAL_BYTES);
        expect(encoded.manifest.totalBytes).toBe(encoded.usedBytes);

        for (const [key, value] of Object.entries(encoded.items)) {
            expect(measureBrowserSyncItemBytes(key, value)).toBeLessThanOrEqual(BROWSER_SYNC_MAX_ITEM_BYTES);
        }

        const decoded = await decodeBrowserSyncPayload(encoded.items);
        expect(decoded).not.toBeNull();
        expect(decoded!.content).toBe(payload);
        expect(decoded!.manifest).toEqual(encoded.manifest);

        const quota = estimateBrowserSyncQuota(encoded.items);
        expect(quota.usedBytes).toBe(encoded.usedBytes);
        expect(quota.maxBytes).toBe(BROWSER_SYNC_MAX_TOTAL_BYTES);
        expect(quota.chunkCount).toBe(encoded.chunkCount);
        expect(quota.fits).toBe(true);
        expect(quota.percent).toBeGreaterThan(0);
    });

    it('CompressionStream 不可用时平滑回退到 raw+b64url 编码，且可正常解码与触发未压缩上限保护', async () => {
        const content = JSON.stringify({format: 'fluentread-drive-config', ciphertext: 'raw-fallback-fixture-payload'});
        const encoded = await encodeBrowserSyncPayload(content, {
            revision: 'rev-raw',
            modifiedTime: '2026-12-04T12:00:00.000Z',
            compressionStream: null,
        });
        expect(encoded.manifest.encoding).toBe('raw+b64url');

        const decoded = await decodeBrowserSyncPayload(encoded.items, {decompressionStream: null});
        expect(decoded?.content).toBe(content);

        await expect(
            decodeBrowserSyncPayload(encoded.items, {maxDecompressedBytes: 10}),
        ).rejects.toMatchObject({code: 'tooLarge'});
    });

    it('DecompressionStream 不可用时读取 gzip 备份返回 unsupported 错误', async () => {
        const encoded = await encodeBrowserSyncPayload('{"format":"fluentread-drive-config","ciphertext":"abc"}', {
            revision: 'rev-gz',
            modifiedTime: '2026-12-04T12:00:00.000Z',
        });
        await expect(
            decodeBrowserSyncPayload(encoded.items, {decompressionStream: null}),
        ).rejects.toMatchObject({code: 'unsupported'});
    });

    it('在解压阶段强制执行最大字节限制，防御 zip 炸弹并释放流', async () => {
        // 高度可压缩的大文本：压缩后远小于 92 KB，但解压后超过自定义上限 1024 字节
        const bombContent = 'A'.repeat(20_000);
        const encoded = await encodeBrowserSyncPayload(bombContent, {
            revision: 'rev-bomb',
            modifiedTime: '2026-12-04T12:00:00.000Z',
        });
        expect(encoded.usedBytes).toBeLessThan(1000);

        await expect(
            decodeBrowserSyncPayload(encoded.items, {maxDecompressedBytes: 1024}),
        ).rejects.toMatchObject({code: 'tooLarge'});
    });

    it('超出总配额上限（92 KB）或分片上限时拒绝编码', async () => {
        // 无法压缩且编码后超 92 KB 的数据（使用 raw+b64url 确保确定性超限）
        const overQuota = 'x'.repeat(72_000);
        await expect(
            encodeBrowserSyncPayload(overQuota, {
                revision: 'rev-over',
                modifiedTime: '2026-12-04T12:00:00.000Z',
                compressionStream: null,
            }),
        ).rejects.toMatchObject({code: 'quota'});

        // 超出分片数量上限
        const huge = 'y'.repeat(BROWSER_SYNC_MAX_CHUNKS * BROWSER_SYNC_MAX_ITEM_BYTES);
        await expect(
            encodeBrowserSyncPayload(huge, {
                revision: 'rev-chunks',
                modifiedTime: '2026-12-04T12:00:00.000Z',
                compressionStream: null,
            }),
        ).rejects.toMatchObject({code: 'quota'});
    });

    it('校验无效修订号、空内容、损坏清单、缺失分片、非法 base64url、损坏 gzip、SHA-256 篡改和非法 UTF-8', async () => {
        await expect(
            encodeBrowserSyncPayload('hello', {revision: 'bad rev', modifiedTime: ''}),
        ).rejects.toMatchObject({code: 'corrupt'});
        await expect(
            encodeBrowserSyncPayload('', {revision: 'rev-empty', modifiedTime: ''}),
        ).rejects.toMatchObject({code: 'corrupt'});

        expect(parseBrowserSyncManifest(undefined)).toBeNull();
        expect(parseBrowserSyncManifest(null)).toBeNull();
        expect(() => parseBrowserSyncManifest('{bad json')).toThrow(BrowserSyncCodecError);
        expect(() => parseBrowserSyncManifest('[]')).toThrow(BrowserSyncCodecError);
        expect(() => parseBrowserSyncManifest({version: 2})).toThrow(BrowserSyncCodecError);
        expect(await decodeBrowserSyncPayload({})).toBeNull();

        // 缺失分片
        const encoded = await encodeBrowserSyncPayload('hello-world-payload', {
            revision: 'rev-valid',
            modifiedTime: '2026-12-04T12:00:00.000Z',
        });
        const missingChunk = {...encoded.items};
        delete missingChunk[browserSyncChunkKey(0)];
        await expect(decodeBrowserSyncPayload(missingChunk)).rejects.toMatchObject({code: 'corrupt'});

        // 非法 base64url
        expect(() => decodeBase64UrlToBytes('bad!char')).toThrow(BrowserSyncCodecError);
        expect(() => decodeBase64UrlToBytes('a')).toThrow(BrowserSyncCodecError);

        // 损坏的 gzip 数据
        const badGzipItems = {
            ...encoded.items,
            [browserSyncChunkKey(0)]: encodeBytesToBase64Url(new Uint8Array([1, 2, 3, 4, 5])),
        };
        await expect(decodeBrowserSyncPayload(badGzipItems)).rejects.toMatchObject({code: 'corrupt'});

        // SHA-256 篡改
        const tamperedManifest = {...encoded.manifest, sha256: '0'.repeat(64)};
        await expect(
            decodeBrowserSyncPayload({
                ...encoded.items,
                [BROWSER_SYNC_MANIFEST_KEY]: JSON.stringify(tamperedManifest),
            }),
        ).rejects.toMatchObject({code: 'integrity'});

        // 非法 UTF-8 字节（SHA-256 正确但 UTF-8 解码失败）
        const invalidUtf8 = new Uint8Array([0xff, 0xfe, 0xfd]);
        const invalidSha = await sha256Hex(invalidUtf8);
        const invalidManifest = {
            version: 1,
            revision: 'rev-utf8',
            modifiedTime: '2026-12-04T12:00:00.000Z',
            encoding: 'raw+b64url',
            chunkCount: 1,
            totalBytes: 200,
            sha256: invalidSha,
        };
        await expect(
            decodeBrowserSyncPayload({
                [BROWSER_SYNC_MANIFEST_KEY]: JSON.stringify(invalidManifest),
                [browserSyncChunkKey(0)]: encodeBytesToBase64Url(invalidUtf8),
            }),
        ).rejects.toMatchObject({code: 'corrupt'});
    });

    it('覆盖两轮 totalBytes 位数进位收敛、环境无 CompressionStream/DecompressionStream 回退与清理键收集', async () => {
        // 触发 totalBytes 位数变化边界（例如 999 -> 1000）
        const medium = 'm'.repeat(580);
        const encoded = await encodeBrowserSyncPayload(medium, {
            revision: 'r1',
            modifiedTime: '2026-12-04T12:00:00.000Z',
            compressionStream: null,
        });
        expect(encoded.manifest.totalBytes).toBe(encoded.usedBytes);

        // 覆盖默认分支中 CompressionStream/DecompressionStream 缺失时的回退
        const originalCompression = globalThis.CompressionStream;
        const originalDecompression = globalThis.DecompressionStream;
        try {
            Object.defineProperty(globalThis, 'CompressionStream', {value: undefined, configurable: true});
            Object.defineProperty(globalThis, 'DecompressionStream', {value: undefined, configurable: true});
            const fallbackEncoded = await encodeBrowserSyncPayload('fallback-global', {
                revision: 'rev-global-raw',
                modifiedTime: '2026-12-04T12:00:00.000Z',
            });
            expect(fallbackEncoded.manifest.encoding).toBe('raw+b64url');
            const gzManifest = {
                ...fallbackEncoded.manifest,
                encoding: 'gzip+b64url',
            };
            await expect(
                decodeBrowserSyncPayload({
                    ...fallbackEncoded.items,
                    [BROWSER_SYNC_MANIFEST_KEY]: JSON.stringify(gzManifest),
                }),
            ).rejects.toMatchObject({code: 'unsupported'});
        } finally {
            Object.defineProperty(globalThis, 'CompressionStream', {value: originalCompression, configurable: true});
            Object.defineProperty(globalThis, 'DecompressionStream', {value: originalDecompression, configurable: true});
        }

        const keys = [
            'unrelatedKey',
            BROWSER_SYNC_MANIFEST_KEY,
            `${BROWSER_SYNC_CHUNK_PREFIX}0`,
            `${BROWSER_SYNC_CHUNK_PREFIX}1`,
            `${BROWSER_SYNC_CHUNK_PREFIX}2`,
            `${BROWSER_SYNC_CHUNK_PREFIX}bad`,
        ];
        expect(collectStaleBrowserSyncChunkKeys(keys, 1)).toEqual([
            `${BROWSER_SYNC_CHUNK_PREFIX}1`,
            `${BROWSER_SYNC_CHUNK_PREFIX}2`,
        ]);
        expect(collectAllBrowserSyncKeys(keys)).toEqual([
            `${BROWSER_SYNC_CHUNK_PREFIX}0`,
            `${BROWSER_SYNC_CHUNK_PREFIX}1`,
            `${BROWSER_SYNC_CHUNK_PREFIX}2`,
            BROWSER_SYNC_MANIFEST_KEY,
        ]);

        // 配额估算在空数据、非业务键和 undefined 值下的行为
        expect(estimateBrowserSyncQuota(null)).toEqual({
            usedBytes: 0,
            maxBytes: BROWSER_SYNC_MAX_TOTAL_BYTES,
            percent: 0,
            chunkCount: 0,
            fits: true,
        });
        expect(estimateBrowserSyncQuota({other: 'ignored'})).toMatchObject({usedBytes: 0, chunkCount: 0, percent: 0});
        expect(measureBrowserSyncItemBytes('k', undefined)).toBe(5);
        expect(new BrowserSyncCodecError('corrupt').message).toBe('Browser sync codec corrupt');
    });

    it('高熵大密文在 gzip 压缩阶段触发配额上限时安全收尾写端且不产生未处理拒绝', async () => {
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
        process.on('unhandledRejection', onUnhandled);
        try {
            // 210 KB 随机字节经 base64url 后约 280 KB，gzip 无法压缩，必然触发 compressPayloadBytes 中的 184 KB 流上限
            const random = new Uint8Array(210_000);
            for (let offset = 0; offset < random.length; offset += 65_536) {
                crypto.getRandomValues(random.subarray(offset, Math.min(offset + 65_536, random.length)));
            }
            const incompressible = encodeBytesToBase64Url(random);
            await expect(
                encodeBrowserSyncPayload(incompressible, {
                    revision: 'rev-huge-gzip',
                    modifiedTime: '2026-12-12T00:00:00.000Z',
                }),
            ).rejects.toMatchObject({code: 'quota'});
            await new Promise(resolve => setTimeout(resolve, 20));
            expect(unhandled).toEqual([]);
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
    });

    it('covers zero-alloc utf8ByteLength code points, subarray buffer views, and precomputedSha256', async () => {
        const {utf8ByteLength} = await import('@/src/core/config/browserSyncCodec');
        const samples = ['ascii', 'café', '中文', '😀', '\ud800', '\udc00', '\ud800x'];
        const encoder = new TextEncoder();
        for (const sample of samples) {
            expect(utf8ByteLength(sample)).toBe(encoder.encode(sample).byteLength);
        }

        // Subarray slice triggers owned-buffer copy path in toOwnedBufferView
        const backed = new Uint8Array([0, 1, 2, 3, 4, 5]);
        const sub = backed.subarray(1, 5);
        const fullDigest = await sha256Hex(new Uint8Array([1, 2, 3, 4]));
        expect(await sha256Hex(sub)).toBe(fullDigest);

        // Valid precomputedSha256 skips re-hashing while invalid format falls back cleanly
        const content = 'precomputed-payload';
        const expectedSha = await sha256Hex(encoder.encode(content));
        const fast = await encodeBrowserSyncPayload(content, {
            revision: 'r-pre',
            modifiedTime: '2026-12-04T12:00:00.000Z',
            compressionStream: null,
            precomputedSha256: expectedSha,
        });
        expect(fast.manifest.sha256).toBe(expectedSha);
        const fallback = await encodeBrowserSyncPayload(content, {
            revision: 'r-bad-pre',
            modifiedTime: '2026-12-04T12:00:00.000Z',
            compressionStream: null,
            precomputedSha256: 'not-a-sha',
        });
        expect(fallback.manifest.sha256).toBe(expectedSha);
    });
});
