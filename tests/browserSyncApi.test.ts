import {describe, expect, it, vi} from 'vitest';
import {createBrowserSyncApi} from '@/src/platform/browser-sync/api';
import {createBrowserSyncAuth, type BrowserSyncStorageArea} from '@/src/platform/browser-sync/auth';
import {
    BROWSER_SYNC_ACCOUNT_ID,
    BROWSER_SYNC_FILE_ID,
    BrowserSyncError,
} from '@/src/platform/browser-sync/constants';
import {
    BROWSER_SYNC_MANIFEST_KEY,
    BROWSER_SYNC_MAX_TOTAL_BYTES,
    browserSyncChunkKey,
    encodeBytesToBase64Url,
} from '@/src/core/config/browserSyncCodec';
import {DRIVE_ENCRYPTION_FORMAT} from '@/src/platform/google-drive/encryption';

function createMemorySyncStorage(initial: Record<string, unknown> = {}) {
    const data = new Map<string, unknown>(Object.entries(initial));
    const storage: BrowserSyncStorageArea = {
        get: vi.fn(async (keys?: string | string[] | null) => {
            if (keys === null || keys === undefined) {
                return Object.fromEntries(data.entries());
            }
            const list = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(list.filter(k => data.has(k)).map(k => [k, data.get(k)]));
        }),
        set: vi.fn(async (items: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(items)) data.set(k, v);
        }),
        remove: vi.fn(async (keys: string | string[]) => {
            const list = Array.isArray(keys) ? keys : [keys];
            for (const k of list) data.delete(k);
        }),
    };
    return {storage, data};
}

const smallEnvelope = JSON.stringify({format: DRIVE_ENCRYPTION_FORMAT, ciphertext: 'small-encrypted-payload'});

describe('浏览器原生同步 Auth 与 API 协议', () => {
    it('在不支持 storage.sync 或受限环境下优雅降级为不可用', async () => {
        const noStorage = createBrowserSyncAuth({storage: null});
        expect(noStorage.availability().available).toBe(false);
        await expect(noStorage.open()).rejects.toMatchObject({code: 'unavailable'});

        const {storage} = createMemorySyncStorage();
        const unsupported = createBrowserSyncAuth({storage, isUnsupportedEnvironment: () => true});
        expect(unsupported.availability().available).toBe(false);
        await expect(unsupported.open()).rejects.toMatchObject({code: 'unavailable'});

        const auth = createBrowserSyncAuth({storage});
        expect(auth.availability()).toEqual({available: true, reason: ''});
        const session = await auth.open();
        expect(session.account).toEqual({id: BROWSER_SYNC_ACCOUNT_ID, email: ''});
        await expect(auth.disconnect()).resolves.toBeUndefined();

        const abortController = new AbortController();
        abortController.abort();
        await expect(auth.open(false, abortController.signal)).rejects.toThrow();
        await expect(session.request(async () => 'ok', abortController.signal)).rejects.toThrow();
        expect(new BrowserSyncError('storage').message).toBe('Browser sync storage');
    });

    it('完整执行写入、读取、更新并清理收缩后的旧分片以及安全删除', async () => {
        const {storage, data} = createMemorySyncStorage({unrelated: 'keep-me'});
        const auth = createBrowserSyncAuth({storage});
        const session = await auth.open();
        const api = createBrowserSyncApi({now: () => Date.UTC(2026, 11, 4, 12, 0, 0)});

        expect(await api.read(session)).toBeNull();

        // 写入较大高熵随机载荷以生成多个分片
        const random = new Uint8Array(12_000);
        crypto.getRandomValues(random);
        const largeEnvelope = JSON.stringify({format: DRIVE_ENCRYPTION_FORMAT, ciphertext: encodeBytesToBase64Url(random)});

        const first = await api.write(session, largeEnvelope, null);
        expect(first).toMatchObject({id: BROWSER_SYNC_FILE_ID, conditionalVersion: true});
        const chunkKeysAfterFirst = [...data.keys()].filter(k => k.startsWith('fluentreadSync:c:'));
        expect(chunkKeysAfterFirst.length).toBeGreaterThan(1);

        const readBack = await api.read(session);
        expect(readBack?.content).toBe(largeEnvelope);
        expect(readBack?.file.version).toBe(first.version);

        // 写入较小内容，旧的多余尾部分片必须被彻底清理
        const second = await api.write(session, smallEnvelope, first);
        expect(second.version).not.toBe(first.version);
        expect([...data.keys()].filter(k => k.startsWith('fluentreadSync:c:'))).toEqual([browserSyncChunkKey(0)]);
        expect(data.get('unrelated')).toBe('keep-me');

        // 配额检测反映当前占用
        const quota = await api.inspectQuota(storage);
        expect(quota).toMatchObject({
            available: true,
            hasRemote: true,
            chunkCount: 1,
            fits: true,
            maxBytes: BROWSER_SYNC_MAX_TOTAL_BYTES,
        });
        expect(quota.usedBytes).toBeGreaterThan(0);
        expect(quota.modifiedTime).toBe('2026-12-04T12:00:00.000Z');

        // 版本不匹配时阻止删除
        await expect(api.remove(session, first)).rejects.toMatchObject({code: 'conflict'});

        // 使用最新修订号安全删除，保留无关键
        await api.remove(session, second);
        expect(await api.read(session)).toBeNull();
        expect(data.has(BROWSER_SYNC_MANIFEST_KEY)).toBe(false);
        expect(data.get('unrelated')).toBe('keep-me');

        // 再次删除已空存储保持幂等成功
        await expect(api.remove(session, second)).resolves.toBeUndefined();
    });

    it('拒绝明文写入、无效版本锁、并发冲突以及写入后核验不一致', async () => {
        const {storage, data} = createMemorySyncStorage();
        const session = await createBrowserSyncAuth({storage}).open();
        const api = createBrowserSyncApi();

        // 明文与损坏 JSON 均拒绝
        await expect(api.write(session, 'not-json', null)).rejects.toMatchObject({code: 'encryptedOnly'});
        await expect(api.write(session, JSON.stringify({format: 'plain', ciphertext: ''}), null)).rejects.toMatchObject({code: 'encryptedOnly'});

        // 无效版本对象阻止覆盖和删除
        const badFile = {id: 'other-id', version: 'v1', modifiedTime: '', conditionalVersion: true as const};
        const noCondFile = {id: BROWSER_SYNC_FILE_ID, version: 'v1', modifiedTime: ''};
        await expect(api.write(session, smallEnvelope, badFile)).rejects.toMatchObject({code: 'version'});
        await expect(api.write(session, smallEnvelope, noCondFile)).rejects.toMatchObject({code: 'version'});
        await expect(api.remove(session, badFile)).rejects.toMatchObject({code: 'version'});

        // 首次写入冲突与更新修订号冲突
        const first = await api.write(session, smallEnvelope, null);
        await expect(api.write(session, smallEnvelope, null)).rejects.toMatchObject({code: 'conflict'});
        await expect(api.write(session, smallEnvelope, {...first, version: 'stale-rev'})).rejects.toMatchObject({code: 'conflict'});

        // 删除后用旧版本写入触发冲突
        await api.remove(session, first);
        await expect(api.write(session, smallEnvelope, first)).rejects.toMatchObject({code: 'conflict'});

        // 模拟写入后其他设备立刻覆盖导致核验失败
        const racingStorage: BrowserSyncStorageArea = {
            ...storage,
            set: vi.fn(async () => {
                // 不实际写入新内容，模拟被另一设备抢占清空
                data.clear();
            }),
        };
        const racingSession = await createBrowserSyncAuth({storage: racingStorage}).open();
        await expect(api.write(racingSession, smallEnvelope, null)).rejects.toMatchObject({code: 'conflict'});
    });

    it('映射配额溢出、完整性损坏、底层存储错误、取消信号以及异常存储响应', async () => {
        // storage.set 抛出 QUOTA_BYTES 错误 -> quota
        const quotaFailStorage: BrowserSyncStorageArea = {
            get: vi.fn(async () => ({})),
            set: vi.fn(async () => {throw new Error('QUOTA_BYTES quota exceeded');}),
            remove: vi.fn(async () => undefined),
        };
        const quotaSession = await createBrowserSyncAuth({storage: quotaFailStorage}).open();
        await expect(createBrowserSyncApi().write(quotaSession, smallEnvelope, null)).rejects.toMatchObject({code: 'quota'});

        // 超过编码器 92 KB 上限 -> quota
        const {storage: rawStorage} = createMemorySyncStorage();
        const rawSession = await createBrowserSyncAuth({storage: rawStorage}).open();
        const hugeEnvelope = JSON.stringify({format: DRIVE_ENCRYPTION_FORMAT, ciphertext: 'a'.repeat(80_000)});
        await expect(
            createBrowserSyncApi({compressionStream: null}).write(rawSession, hugeEnvelope, null),
        ).rejects.toMatchObject({code: 'quota'});

        // 存储读取/删除抛出未知错误 -> storage；损坏清单 -> corrupt；SHA-256 篡改 -> integrity
        const brokenGetStorage: BrowserSyncStorageArea = {
            get: vi.fn(async () => {throw new Error('disk io error');}),
            set: vi.fn(async () => undefined),
            remove: vi.fn(async () => undefined),
        };
        const brokenSession = await createBrowserSyncAuth({storage: brokenGetStorage}).open();
        await expect(createBrowserSyncApi().read(brokenSession)).rejects.toMatchObject({code: 'storage'});

        const {storage: corruptStorage, data: corruptData} = createMemorySyncStorage({[BROWSER_SYNC_MANIFEST_KEY]: '{broken'});
        const corruptSession = await createBrowserSyncAuth({storage: corruptStorage}).open();
        const api = createBrowserSyncApi();
        await expect(api.read(corruptSession)).rejects.toMatchObject({code: 'corrupt'});
        await expect(api.write(corruptSession, smallEnvelope, null)).rejects.toMatchObject({code: 'corrupt'});
        await expect(api.remove(corruptSession, {id: BROWSER_SYNC_FILE_ID, version: 'v1', modifiedTime: '', conditionalVersion: true})).rejects.toMatchObject({code: 'corrupt'});

        // inspectQuota 在存储不可用、返回非对象或清单损坏时仍安全返回
        expect(await api.inspectQuota(null)).toMatchObject({available: false, hasRemote: false, usedBytes: 0});
        expect(await api.inspectQuota(corruptStorage)).toMatchObject({available: true, hasRemote: true, modifiedTime: null});
        const weirdGetStorage: BrowserSyncStorageArea = {
            get: vi.fn(async () => null as unknown as Record<string, unknown>),
            set: vi.fn(async () => undefined),
            remove: vi.fn(async () => undefined),
        };
        expect(await api.inspectQuota(weirdGetStorage)).toMatchObject({available: true, hasRemote: false, usedBytes: 0});
        expect(await api.read(await createBrowserSyncAuth({storage: weirdGetStorage}).open())).toBeNull();

        // 完整性错误映射
        corruptData.clear();
        const saved = await api.write(corruptSession, smallEnvelope, null);
        const manifest = JSON.parse(corruptData.get(BROWSER_SYNC_MANIFEST_KEY) as string);
        manifest.sha256 = 'f'.repeat(64);
        corruptData.set(BROWSER_SYNC_MANIFEST_KEY, JSON.stringify(manifest));
        await expect(api.read(corruptSession)).rejects.toMatchObject({code: 'integrity'});

        // remove 失败（null 错误）与 stale chunk remove 失败映射为 storage，透传已有 BrowserSyncError
        corruptData.clear();
        const failRemoveStorage: BrowserSyncStorageArea = {
            get: vi.fn(async () => ({
                [BROWSER_SYNC_MANIFEST_KEY]: JSON.stringify({...manifest, revision: saved.version, chunkCount: 1}),
                [browserSyncChunkKey(0)]: 'abc',
                [browserSyncChunkKey(1)]: 'stale',
            })),
            set: vi.fn(async () => undefined),
            remove: vi.fn(async () => {throw null;}),
        };
        const failRemoveSession = await createBrowserSyncAuth({storage: failRemoveStorage}).open();
        await expect(api.write(failRemoveSession, smallEnvelope, saved)).rejects.toMatchObject({code: 'storage'});
        await expect(api.remove(failRemoveSession, saved)).rejects.toMatchObject({code: 'storage'});

        const passthroughErrStorage: BrowserSyncStorageArea = {
            get: vi.fn(async () => {throw new BrowserSyncError('unavailable', 'custom');}),
            set: vi.fn(async () => undefined),
            remove: vi.fn(async () => undefined),
        };
        await expect(api.read(await createBrowserSyncAuth({storage: passthroughErrStorage}).open()))
            .rejects.toMatchObject({code: 'unavailable'});

        // AbortSignal 在 readItems 与 decodeBrowserSyncPayload 阶段均正确传播 AbortError
        const controller = new AbortController();
        const abortingStorage: BrowserSyncStorageArea = {
            get: vi.fn(async () => {
                controller.abort();
                return {};
            }),
            set: vi.fn(async () => undefined),
            remove: vi.fn(async () => undefined),
        };
        const abortSession = await createBrowserSyncAuth({storage: abortingStorage}).open();
        await expect(api.read(abortSession, controller.signal)).rejects.toThrow();

        const decodeAbortController = new AbortController();
        const {storage: decodeStorage} = createMemorySyncStorage();
        const decodeSession = await createBrowserSyncAuth({storage: decodeStorage}).open();
        await api.write(decodeSession, smallEnvelope, null);
        const abortDuringDecompress = class extends DecompressionStream {
            constructor(format: CompressionFormat) {
                super(format);
                decodeAbortController.abort();
            }
        } as unknown as typeof DecompressionStream;
        await expect(
            createBrowserSyncApi({decompressionStream: abortDuringDecompress}).read(decodeSession, decodeAbortController.signal),
        ).rejects.toMatchObject({name: 'AbortError'});

        const rejectAbortStorage: BrowserSyncStorageArea = {
            get: vi.fn(async () => {throw new DOMException('Aborted', 'AbortError');}),
            set: vi.fn(async () => undefined),
            remove: vi.fn(async () => undefined),
        };
        await expect(api.read(await createBrowserSyncAuth({storage: rejectAbortStorage}).open())).rejects.toThrow('Aborted');

        // MAX_WRITE_OPERATIONS 速率限制不误报为 92 KB 配额不足
        const rateLimitStorage: BrowserSyncStorageArea = {
            get: vi.fn(async () => ({})),
            set: vi.fn(async () => {throw new Error('This request exceeds the MAX_WRITE_OPERATIONS_PER_MINUTE quota.');}),
            remove: vi.fn(async () => undefined),
        };
        const rateSession = await createBrowserSyncAuth({storage: rateLimitStorage}).open();
        await expect(api.write(rateSession, smallEnvelope, null)).rejects.toMatchObject({
            code: 'storage',
            message: '浏览器同步写入过于频繁，请稍后重试。',
        });

        // 损坏或半同步的清单/分片可通过 readForDelete + remove 彻底清理并恢复同步
        const {storage: recoveryStorage, data: recoveryData} = createMemorySyncStorage({
            [BROWSER_SYNC_MANIFEST_KEY]: '{corrupted-manifest',
            [browserSyncChunkKey(0)]: 'orphan-chunk',
        });
        const recoverySession = await createBrowserSyncAuth({storage: recoveryStorage}).open();
        const corruptRemote = await api.readForDelete(recoverySession);
        expect(corruptRemote).not.toBeNull();
        expect(corruptRemote!.file.version.startsWith('corrupt:')).toBe(true);

        // 并发修改损坏内容时拒绝删除（conflict）
        recoveryData.set(browserSyncChunkKey(0), 'mutated-orphan-chunk');
        await expect(api.remove(recoverySession, corruptRemote!.file)).rejects.toMatchObject({code: 'conflict'});

        // 重新读取后清理成功，且可重新正常上传
        const freshCorrupt = await api.readForDelete(recoverySession);
        await api.remove(recoverySession, freshCorrupt!.file);
        expect(recoveryData.size).toBe(0);
        expect(await api.readForDelete(recoverySession)).toBeNull();
        expect(await api.write(recoverySession, smallEnvelope, null)).toMatchObject({id: BROWSER_SYNC_FILE_ID});

        // readForDelete 对正常备份返回完整解码结果，且透传 AbortError
        const healthyForDelete = await api.readForDelete(recoverySession);
        expect(healthyForDelete?.content).toBe(smallEnvelope);

        // 仅含孤立分片（无清单键）时按普通版本调用 remove 也可安全清理
        const {storage: orphanOnlyStorage, data: orphanOnlyData} = createMemorySyncStorage({
            [browserSyncChunkKey(0)]: 'orphan-only-chunk',
        });
        const orphanOnlySession = await createBrowserSyncAuth({storage: orphanOnlyStorage}).open();
        await api.remove(orphanOnlySession, {id: BROWSER_SYNC_FILE_ID, version: 'rev-1', modifiedTime: '', conditionalVersion: true});
        expect(orphanOnlyData.size).toBe(0);
        const abortForDelete = new AbortController();
        const abortDecompressForDelete = class extends DecompressionStream {
            constructor(format: CompressionFormat) {
                super(format);
                abortForDelete.abort();
            }
        } as unknown as typeof DecompressionStream;
        await expect(
            createBrowserSyncApi({decompressionStream: abortDecompressForDelete}).readForDelete(recoverySession, abortForDelete.signal),
        ).rejects.toMatchObject({name: 'AbortError'});

        // 显式 verifyIntegrity: true 执行完整读回解压与 SHA-256 校验（成功与并发覆写冲突）
        const {storage: integrityStorage, data: integrityData} = createMemorySyncStorage();
        const integritySession = await createBrowserSyncAuth({storage: integrityStorage}).open();
        const verifiedFile = await api.write(integritySession, smallEnvelope, null, {verifyIntegrity: true});
        expect(verifiedFile).toMatchObject({id: BROWSER_SYNC_FILE_ID, conditionalVersion: true});

        const racingVerifyStorage: BrowserSyncStorageArea = {
            ...integrityStorage,
            set: vi.fn(async () => { integrityData.clear(); }),
        };
        const racingVerifySession = await createBrowserSyncAuth({storage: racingVerifyStorage}).open();
        await expect(
            api.write(racingVerifySession, smallEnvelope, verifiedFile, {verifyIntegrity: true}),
        ).rejects.toMatchObject({code: 'conflict'});
    });
});
