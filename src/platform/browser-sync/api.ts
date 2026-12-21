/**
 * @file src/platform/browser-sync/api.ts
 * 文件职责：基于 browser.storage.sync 实现加密配置备份的分片读写、乐观修订锁、过期分片清理、安全删除与实时配额检测。
 * 主要内容：读写前校验加密信封与 SHA-256 完整性，写入和删除前重新核对清单修订号防止跨设备静默覆盖，提交后清理多余尾部分片并读回核验，并提供 inspectQuota 供设置页展示配额进度条。
 * 模块边界：只消费已加密信封字符串与 BrowserSyncSession，不执行配置合并、口令持久化或页面 UI 逻辑。
 */
import {canMutateCloudFile, type CloudSyncFile, type CloudSyncRemote} from '@/src/core/config/cloudSync';
import {
    BROWSER_SYNC_MANIFEST_KEY,
    BROWSER_SYNC_MAX_TOTAL_BYTES,
    BrowserSyncCodecError,
    collectAllBrowserSyncKeys,
    collectStaleBrowserSyncChunkKeys,
    decodeBrowserSyncPayload,
    encodeBrowserSyncPayload,
    estimateBrowserSyncQuota,
    parseBrowserSyncManifest,
    type BrowserSyncQuotaEstimate,
} from '@/src/core/config/browserSyncCodec';
import {DRIVE_ENCRYPTION_FORMAT} from '@/src/platform/google-drive/encryption';
import type {BrowserSyncSession, BrowserSyncStorageArea} from './auth';
import {BROWSER_SYNC_FILE_ID, BrowserSyncError} from './constants';

export interface BrowserSyncQuotaStatus extends BrowserSyncQuotaEstimate {
    available: boolean;
    hasRemote: boolean;
    modifiedTime: string | null;
}

export interface BrowserSyncApiOptions {
    now?: () => number;
    compressionStream?: typeof CompressionStream | null;
    decompressionStream?: typeof DecompressionStream | null;
    maxDecompressedBytes?: number;
}

export interface BrowserSyncWriteOptions {
    verifyIntegrity?: boolean;
}

const CORRUPT_VERSION_PREFIX = 'corrupt:';

function isWriteRateLimitError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error ?? '');
    return /MAX_WRITE_OPERATIONS/iu.test(message);
}

function isQuotaStorageError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error ?? '');
    return /quota|QUOTA_BYTES|max_items/iu.test(message);
}

function mapCodecError(error: unknown): BrowserSyncError {
    if (error instanceof BrowserSyncError) return error;
    if (error instanceof BrowserSyncCodecError) {
        if (error.code === 'quota') return new BrowserSyncError('quota', error.message);
        if (error.code === 'integrity') return new BrowserSyncError('integrity', error.message);
        return new BrowserSyncError('corrupt', error.message);
    }
    if (isWriteRateLimitError(error)) {
        return new BrowserSyncError('storage', '浏览器同步写入过于频繁，请稍后重试。');
    }
    if (isQuotaStorageError(error)) {
        return new BrowserSyncError('quota', '浏览器原生同步存储空间不足（上限约 92 KB）。');
    }
    return new BrowserSyncError('storage', '读写浏览器原生同步存储失败，请稍后重试。');
}

async function computeCorruptSnapshot(items: Record<string, unknown>, keys: readonly string[]): Promise<{version: string; content: string}> {
    const content = JSON.stringify(keys.map(key => [key, items[key]]));
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content));
    const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    return {version: `${CORRUPT_VERSION_PREFIX}${hash}`, content};
}

function assertEncryptedEnvelope(content: string): void {
    let parsed: unknown;
    try {
        parsed = JSON.parse(content);
    } catch {
        throw new BrowserSyncError('encryptedOnly', '浏览器同步只允许写入加密配置信封。');
    }
    if (
        !parsed
        || typeof parsed !== 'object'
        || !('format' in parsed)
        || parsed.format !== DRIVE_ENCRYPTION_FORMAT
        || !('ciphertext' in parsed)
        || typeof parsed.ciphertext !== 'string'
        || !parsed.ciphertext
    ) {
        throw new BrowserSyncError('encryptedOnly', '浏览器同步只允许写入加密配置信封。');
    }
}

export function createBrowserSyncApi(options: BrowserSyncApiOptions = {}) {
    const now = options.now ?? Date.now;

    async function readItems(session: BrowserSyncSession, signal?: AbortSignal): Promise<Record<string, unknown>> {
        signal?.throwIfAborted();
        return session.request(async () => {
            signal?.throwIfAborted();
            try {
                const items = await session.storage.get(null);
                signal?.throwIfAborted();
                return items && typeof items === 'object' ? items : {};
            } catch (error) {
                if (error instanceof DOMException && error.name === 'AbortError') throw error;
                throw mapCodecError(error);
            }
        }, signal);
    }

    async function read(session: BrowserSyncSession, signal?: AbortSignal): Promise<CloudSyncRemote | null> {
        const items = await readItems(session, signal);
        try {
            const decoded = await decodeBrowserSyncPayload(items, {
                maxDecompressedBytes: options.maxDecompressedBytes,
                decompressionStream: options.decompressionStream,
            });
            signal?.throwIfAborted();
            if (!decoded) return null;
            return {
                file: {
                    id: BROWSER_SYNC_FILE_ID,
                    version: decoded.manifest.revision,
                    modifiedTime: decoded.manifest.modifiedTime,
                    conditionalVersion: true,
                },
                content: decoded.content,
            };
        } catch (error) {
            if (error instanceof DOMException && error.name === 'AbortError') throw error;
            throw mapCodecError(error);
        }
    }

    async function readForDelete(session: BrowserSyncSession, signal?: AbortSignal): Promise<CloudSyncRemote | null> {
        const items = await readItems(session, signal);
        const allKeys = collectAllBrowserSyncKeys(Object.keys(items));
        if (allKeys.length === 0) return null;
        try {
            const decoded = await decodeBrowserSyncPayload(items, {
                maxDecompressedBytes: options.maxDecompressedBytes,
                decompressionStream: options.decompressionStream,
            });
            signal?.throwIfAborted();
            if (decoded) {
                return {
                    file: {
                        id: BROWSER_SYNC_FILE_ID,
                        version: decoded.manifest.revision,
                        modifiedTime: decoded.manifest.modifiedTime,
                        conditionalVersion: true,
                    },
                    content: decoded.content,
                };
            }
        } catch (error) {
            if (error instanceof DOMException && error.name === 'AbortError') throw error;
            // 损坏或半同步的清单/分片仍需支持通过删除流程彻底清理。
        }
        const corrupt = await computeCorruptSnapshot(items, allKeys);
        return {
            file: {
                id: BROWSER_SYNC_FILE_ID,
                version: corrupt.version,
                modifiedTime: '',
                conditionalVersion: true,
            },
            content: corrupt.content,
        };
    }

    async function write(
        session: BrowserSyncSession,
        content: string,
        previous: CloudSyncFile | null,
        writeOptions?: BrowserSyncWriteOptions,
    ): Promise<CloudSyncFile> {
        assertEncryptedEnvelope(content);
        if (previous && (previous.id !== BROWSER_SYNC_FILE_ID || !canMutateCloudFile(previous))) {
            throw new BrowserSyncError('version', '浏览器同步备份缺少有效的条件版本号，已阻止覆盖。');
        }
        const existingItems = await readItems(session);
        let existingManifest: ReturnType<typeof parseBrowserSyncManifest> = null;
        try {
            existingManifest = parseBrowserSyncManifest(existingItems[BROWSER_SYNC_MANIFEST_KEY]);
        } catch (error) {
            // 若历史清单已损坏且未预期覆盖已有有效版本，阻止静默覆盖；首次覆盖必须先显式删除损坏备份。
            throw mapCodecError(error);
        }

        if (!previous && existingManifest) {
            throw new BrowserSyncError('conflict', '浏览器同步中已存在新备份，请重新预览后再保存。');
        }
        if (previous && (!existingManifest || existingManifest.revision !== previous.version)) {
            throw new BrowserSyncError('conflict', '浏览器同步备份已由其他设备更新，请重新预览后再保存。');
        }

        const revision = crypto.randomUUID();
        const modifiedTime = new Date(now()).toISOString();
        let encoded: Awaited<ReturnType<typeof encodeBrowserSyncPayload>>;
        try {
            encoded = await encodeBrowserSyncPayload(content, {
                revision,
                modifiedTime,
                compressionStream: options.compressionStream,
            });
        } catch (error) {
            throw mapCodecError(error);
        }

        await session.request(async () => {
            try {
                await session.storage.set(encoded.items);
            } catch (error) {
                throw mapCodecError(error);
            }
        });

        const staleKeys = collectStaleBrowserSyncChunkKeys(Object.keys(existingItems), encoded.chunkCount);
        if (staleKeys.length > 0) {
            await session.request(async () => {
                try {
                    await session.storage.remove(staleKeys);
                } catch (error) {
                    throw mapCodecError(error);
                }
            });
        }

        if (writeOptions?.verifyIntegrity) {
            const verified = await read(session);
            if (!verified || verified.file.version !== revision || verified.content !== content) {
                throw new BrowserSyncError('conflict', '浏览器同步写入后核验不一致，可能已被其他设备并发修改。');
            }
            return verified.file;
        }
        const readBackItems = await readItems(session);
        const expectedEntries = Object.entries(encoded.items);
        const matchesWritten = expectedEntries.every(([key, value]) => readBackItems[key] === value)
            && collectStaleBrowserSyncChunkKeys(Object.keys(readBackItems), encoded.chunkCount).length === 0;
        if (!matchesWritten) {
            throw new BrowserSyncError('conflict', '浏览器同步写入后核验不一致，可能已被其他设备并发修改。');
        }
        return {
            id: BROWSER_SYNC_FILE_ID,
            version: revision,
            modifiedTime,
            conditionalVersion: true,
        };
    }

    async function remove(session: BrowserSyncSession, previous: CloudSyncFile): Promise<void> {
        if (previous.id !== BROWSER_SYNC_FILE_ID || !canMutateCloudFile(previous)) {
            throw new BrowserSyncError('version', '浏览器同步备份缺少有效的条件版本号，已阻止删除。');
        }
        const existingItems = await readItems(session);
        const allKeys = collectAllBrowserSyncKeys(Object.keys(existingItems));
        if (allKeys.length === 0) return;
        if (previous.version.startsWith(CORRUPT_VERSION_PREFIX)) {
            const current = await computeCorruptSnapshot(existingItems, allKeys);
            if (current.version !== previous.version) {
                throw new BrowserSyncError('conflict', '浏览器同步备份已变化，请重新检查后再删除。');
            }
        } else {
            const rawManifest = existingItems[BROWSER_SYNC_MANIFEST_KEY];
            if (rawManifest !== undefined && rawManifest !== null) {
                let existingManifest: ReturnType<typeof parseBrowserSyncManifest> = null;
                try {
                    existingManifest = parseBrowserSyncManifest(rawManifest);
                } catch (error) {
                    throw mapCodecError(error);
                }
                if (existingManifest && existingManifest.revision !== previous.version) {
                    throw new BrowserSyncError('conflict', '浏览器同步备份已变化，请重新检查后再删除。');
                }
            }
        }
        await session.request(async () => {
            try {
                await session.storage.remove(allKeys);
            } catch (error) {
                throw mapCodecError(error);
            }
        });
    }

    async function inspectQuota(storage: BrowserSyncStorageArea | null | undefined): Promise<BrowserSyncQuotaStatus> {
        if (!storage || typeof storage.get !== 'function') {
            return {
                available: false,
                hasRemote: false,
                modifiedTime: null,
                usedBytes: 0,
                maxBytes: BROWSER_SYNC_MAX_TOTAL_BYTES,
                percent: 0,
                chunkCount: 0,
                fits: true,
            };
        }
        const items = await storage.get(null);
        const safeItems = items && typeof items === 'object' ? items : {};
        const estimate = estimateBrowserSyncQuota(safeItems);
        let hasRemote = false;
        let modifiedTime: string | null = null;
        try {
            const manifest = parseBrowserSyncManifest(safeItems[BROWSER_SYNC_MANIFEST_KEY]);
            if (manifest) {
                hasRemote = true;
                modifiedTime = manifest.modifiedTime;
            }
        } catch {
            hasRemote = safeItems[BROWSER_SYNC_MANIFEST_KEY] !== undefined && safeItems[BROWSER_SYNC_MANIFEST_KEY] !== null;
        }
        return {
            available: true,
            hasRemote,
            modifiedTime,
            ...estimate,
        };
    }

    return {read, readForDelete, write, remove, inspectQuota};
}
