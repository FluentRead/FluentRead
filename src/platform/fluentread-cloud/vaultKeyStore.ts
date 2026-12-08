/**
 * @file src/platform/fluentread-cloud/vaultKeyStore.ts
 * 文件职责：按设备态、会话态与单次不留存策略安全管理派生后的保险库主密钥（VMK），绝不持久化原始加密口令。
 * 主要内容：设备态通过扩展源 IndexedDB 结构化克隆保存不可导出的 HKDF CryptoKey；会话态仅在 browser.storage.session（不可用时退回内存）保留临时 VMK 字节并按需重建不可导出 CryptoKey；提供加载、锁定与清理接口。
 * 模块边界：仅管理本机 VMK 生命周期与 IndexedDB/session 存储端口，不接触用户明文口令、配置数据或远程网络。
 */
import {
    decodeBase64,
    encodeBase64,
    importVmkCryptoKey,
    VAULT_VMK_BYTES,
    type VaultCryptoRuntime,
} from './vaultCrypto';
import type {CloudKeyRetentionMode} from './types';

export const FLUENTREAD_CLOUD_KEY_DB_NAME = 'FluentReadCloudKeyVault' as const;
export const FLUENTREAD_CLOUD_KEY_STORE_NAME = 'vmk_keys' as const;
export const FLUENTREAD_CLOUD_KEY_RECORD_ID = 'active' as const;
export const FLUENTREAD_CLOUD_SESSION_VMK_KEY = 'fluentread:cloudVaultSessionVmk' as const;

export interface VaultKeyBinding {
    userId: string;
    vaultId: string;
    vaultVersion: number;
    keyWrapVersion: number;
}

export interface StoredVaultKeyEntry extends VaultKeyBinding {
    vmkKey: CryptoKey;
    mode: CloudKeyRetentionMode;
    savedAt: number;
}

export interface VaultKeySessionStorage {
    get(key: string): Promise<Record<string, unknown>>;
    set(items: Record<string, unknown>): Promise<void>;
    remove(key: string): Promise<void>;
}

export interface VaultKeyStorePorts {
    indexedDB?: IDBFactory;
    sessionStorage?: VaultKeySessionStorage;
    cryptoRuntime?: VaultCryptoRuntime;
    now?: () => number;
}

export interface VaultKeyStoreStatus {
    unlocked: boolean;
    mode: CloudKeyRetentionMode;
    binding: VaultKeyBinding | null;
}

interface IdbVmkRecord extends VaultKeyBinding {
    id: typeof FLUENTREAD_CLOUD_KEY_RECORD_ID;
    vmkKey: CryptoKey;
    savedAt: number;
}

interface SessionVmkRecord extends VaultKeyBinding {
    version: 1;
    vmkB64: string;
    savedAt: number;
}

function isValidBinding<T extends Partial<VaultKeyBinding>>(value: T): value is T & VaultKeyBinding {
    return typeof value.userId === 'string' && value.userId.length > 0
        && typeof value.vaultId === 'string' && value.vaultId.length > 0
        && typeof value.vaultVersion === 'number' && Number.isSafeInteger(value.vaultVersion) && value.vaultVersion >= 1
        && typeof value.keyWrapVersion === 'number' && Number.isSafeInteger(value.keyWrapVersion) && value.keyWrapVersion >= 1;
}

function matchesBinding(entry: VaultKeyBinding, expected?: Partial<VaultKeyBinding>): boolean {
    if (!expected) return true;
    if (expected.userId !== undefined && entry.userId !== expected.userId) return false;
    if (expected.vaultId !== undefined && entry.vaultId !== expected.vaultId) return false;
    if (expected.vaultVersion !== undefined && entry.vaultVersion !== expected.vaultVersion) return false;
    return true;
}

function openKeyDb(idbFactory: IDBFactory): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        const request = idbFactory.open(FLUENTREAD_CLOUD_KEY_DB_NAME, 1);
        request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains(FLUENTREAD_CLOUD_KEY_STORE_NAME)) {
                db.createObjectStore(FLUENTREAD_CLOUD_KEY_STORE_NAME, {keyPath: 'id'});
            }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('无法打开密钥保险库'));
    });
}

async function withKeyStore<T>(
    idbFactory: IDBFactory | undefined,
    mode: IDBTransactionMode,
    run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T | null> {
    if (!idbFactory) return null;
    let db: IDBDatabase | null = null;
    try {
        db = await openKeyDb(idbFactory);
        return await new Promise<T>((resolve, reject) => {
            const tx = db!.transaction(FLUENTREAD_CLOUD_KEY_STORE_NAME, mode);
            const request = run(tx.objectStore(FLUENTREAD_CLOUD_KEY_STORE_NAME));
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error ?? new Error('密钥保险库读写失败'));
        });
    } catch {
        return null;
    } finally {
        db?.close();
    }
}

export interface VaultKeyStore {
    store(params: {
        mode: CloudKeyRetentionMode;
        binding: VaultKeyBinding;
        vmkKey: CryptoKey;
        rawVmk?: Uint8Array;
    }): Promise<void>;
    load(expected?: Partial<VaultKeyBinding>): Promise<StoredVaultKeyEntry | null>;
    getStatus(expected?: Partial<VaultKeyBinding>): Promise<VaultKeyStoreStatus>;
    lock(): Promise<void>;
    clear(): Promise<void>;
}

export function createVaultKeyStore(ports: VaultKeyStorePorts = {}): VaultKeyStore {
    const idbFactory = 'indexedDB' in ports ? ports.indexedDB : globalThis.indexedDB;
    const now = ports.now ?? Date.now;
    let memoryEntry: StoredVaultKeyEntry | null = null;

    async function clearSession(): Promise<void> {
        if (!ports.sessionStorage) return;
        try {
            await ports.sessionStorage.remove(FLUENTREAD_CLOUD_SESSION_VMK_KEY);
        } catch {
            // 浏览器限制 session 存储时仅清理内存状态。
        }
    }

    async function clearDevice(): Promise<void> {
        await withKeyStore(idbFactory, 'readwrite', store => store.delete(FLUENTREAD_CLOUD_KEY_RECORD_ID));
    }

    async function readDeviceRecord(): Promise<StoredVaultKeyEntry | null> {
        const record = await withKeyStore<IdbVmkRecord | undefined>(
            idbFactory,
            'readonly',
            store => store.get(FLUENTREAD_CLOUD_KEY_RECORD_ID),
        );
        if (!record || !isValidBinding(record) || !record.vmkKey || typeof record.savedAt !== 'number') {
            return null;
        }
        return {
            userId: record.userId,
            vaultId: record.vaultId,
            vaultVersion: record.vaultVersion,
            keyWrapVersion: record.keyWrapVersion,
            vmkKey: record.vmkKey,
            mode: 'device',
            savedAt: record.savedAt,
        };
    }

    async function readSessionRecord(): Promise<StoredVaultKeyEntry | null> {
        if (!ports.sessionStorage) return null;
        let rawMap: Record<string, unknown>;
        try {
            rawMap = await ports.sessionStorage.get(FLUENTREAD_CLOUD_SESSION_VMK_KEY);
        } catch {
            return null;
        }
        const raw = rawMap?.[FLUENTREAD_CLOUD_SESSION_VMK_KEY] as Partial<SessionVmkRecord> | undefined;
        if (
            !raw
            || raw.version !== 1
            || !isValidBinding(raw)
            || typeof raw.vmkB64 !== 'string'
            || typeof raw.savedAt !== 'number'
        ) {
            return null;
        }
        let decoded: Uint8Array<ArrayBuffer>;
        try {
            decoded = decodeBase64(raw.vmkB64, VAULT_VMK_BYTES);
        } catch {
            return null;
        }
        try {
            const vmkKey = await importVmkCryptoKey(decoded, ports.cryptoRuntime);
            return {
                userId: raw.userId,
                vaultId: raw.vaultId,
                vaultVersion: raw.vaultVersion,
                keyWrapVersion: raw.keyWrapVersion,
                vmkKey,
                mode: 'session',
                savedAt: raw.savedAt,
            };
        } finally {
            decoded.fill(0);
        }
    }

    async function store(params: {
        mode: CloudKeyRetentionMode;
        binding: VaultKeyBinding;
        vmkKey: CryptoKey;
        rawVmk?: Uint8Array;
    }): Promise<void> {
        const savedAt = now();
        if (params.mode === 'none') {
            memoryEntry = null;
            await clearDevice();
            await clearSession();
            return;
        }
        if (params.mode === 'device') {
            await clearSession();
            const record: IdbVmkRecord = {
                id: FLUENTREAD_CLOUD_KEY_RECORD_ID,
                ...params.binding,
                vmkKey: params.vmkKey,
                savedAt,
            };
            await withKeyStore(idbFactory, 'readwrite', storeApi => storeApi.put(record));
            memoryEntry = {...params.binding, vmkKey: params.vmkKey, mode: 'device', savedAt};
            return;
        }
        // session 模式：仅向浏览器受信任会话存储写入临时 VMK，不写入磁盘 IndexedDB。
        await clearDevice();
        memoryEntry = {...params.binding, vmkKey: params.vmkKey, mode: 'session', savedAt};
        if (ports.sessionStorage && params.rawVmk && params.rawVmk.byteLength === VAULT_VMK_BYTES) {
            const record: SessionVmkRecord = {
                version: 1,
                ...params.binding,
                vmkB64: encodeBase64(params.rawVmk),
                savedAt,
            };
            try {
                await ports.sessionStorage.set({[FLUENTREAD_CLOUD_SESSION_VMK_KEY]: record});
            } catch {
                // 会话存储写入失败时保留在后台内存，绝不降级到磁盘或 sync 存储。
            }
        }
    }

    async function load(expected?: Partial<VaultKeyBinding>): Promise<StoredVaultKeyEntry | null> {
        if (memoryEntry && matchesBinding(memoryEntry, expected)) {
            return memoryEntry;
        }
        const device = await readDeviceRecord();
        if (device && matchesBinding(device, expected)) {
            memoryEntry = device;
            return device;
        }
        const session = await readSessionRecord();
        if (session && matchesBinding(session, expected)) {
            memoryEntry = session;
            return session;
        }
        return null;
    }

    async function getStatus(expected?: Partial<VaultKeyBinding>): Promise<VaultKeyStoreStatus> {
        const entry = await load(expected);
        if (!entry) {
            return {unlocked: false, mode: 'none', binding: null};
        }
        return {
            unlocked: true,
            mode: entry.mode,
            binding: {
                userId: entry.userId,
                vaultId: entry.vaultId,
                vaultVersion: entry.vaultVersion,
                keyWrapVersion: entry.keyWrapVersion,
            },
        };
    }

    async function lock(): Promise<void> {
        memoryEntry = null;
        await clearSession();
        await clearDevice();
    }

    async function clear(): Promise<void> {
        await lock();
    }

    return {store, load, getStatus, lock, clear};
}
