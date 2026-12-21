/**
 * @file src/platform/fluentread-cloud/vaultKeyStore.ts
 * 文件职责：按设备态、会话态与单次不留存策略安全管理派生后的保险库主密钥（VMK），绝不持久化原始加密口令或明文会话 VMK 字节。
 * 主要内容：设备态通过扩展源 IndexedDB 结构化克隆保存不可导出的 HKDF CryptoKey；会话态先强制开启 TRUSTED_CONTEXTS 访问级别，再采用分片包装策略将不可导出 AES-GCM 会话包装密钥存于 IndexedDB（FluentReadCloudSessionWrap）且仅把密文写入 browser.storage.session，实现浏览器关闭即销毁且兼容 MV3 唤醒。
 * 模块边界：仅管理本机 VMK 生命周期与 IndexedDB/session 存储端口，不接触用户明文口令、配置数据或远程网络。
 */
import {
    decodeBase64,
    encodeBase64,
    importVmkCryptoKey,
    VAULT_GCM_IV_BYTES,
    VAULT_GCM_TAG_BYTES,
    VAULT_VMK_BYTES,
    type VaultCryptoRuntime,
} from './vaultCrypto';
import type {CloudKeyRetentionMode} from './types';

export const FLUENTREAD_CLOUD_KEY_DB_NAME = 'FluentReadCloudKeyVault' as const;
export const FLUENTREAD_CLOUD_KEY_STORE_NAME = 'vmk_keys' as const;
export const FLUENTREAD_CLOUD_SESSION_WRAP_DB_NAME = 'FluentReadCloudSessionWrap' as const;
export const FLUENTREAD_CLOUD_SESSION_WRAP_STORE_NAME = 'wrap_keys' as const;
export const FLUENTREAD_CLOUD_KEY_RECORD_ID = 'active' as const;
export const FLUENTREAD_CLOUD_SESSION_VMK_KEY = 'fluentread:cloudVaultSessionVmk' as const;

const textEncoder = new TextEncoder();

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
    setAccessLevel?(options: {accessLevel: 'TRUSTED_CONTEXTS' | 'TRUSTED_AND_UNTRUSTED_CONTEXTS'}): Promise<void>;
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

interface SessionWrapRecord extends VaultKeyBinding {
    id: typeof FLUENTREAD_CLOUD_KEY_RECORD_ID;
    wrapKey: CryptoKey;
    savedAt: number;
}

interface SessionWrappedVmkRecord extends VaultKeyBinding {
    version: 2;
    ivB64: string;
    wrappedVmkB64: string;
    savedAt: number;
}

function buildSessionWrapAad(binding: VaultKeyBinding): Uint8Array<ArrayBuffer> {
    return textEncoder.encode(
        `fr-session-wrap|v2|${binding.userId}|${binding.vaultId}|${binding.vaultVersion}|${binding.keyWrapVersion}`,
    );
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

const idbConnectionCaches = new WeakMap<IDBFactory, Map<string, Promise<IDBDatabase>>>();

function getCachedIdbConnection(
    idbFactory: IDBFactory,
    dbName: string,
    storeName: string,
): Promise<IDBDatabase> {
    let factoryCache = idbConnectionCaches.get(idbFactory);
    if (!factoryCache) {
        factoryCache = new Map();
        idbConnectionCaches.set(idbFactory, factoryCache);
    }
    const cacheKey = `${dbName}\0${storeName}`;
    const existing = factoryCache.get(cacheKey);
    if (existing) return existing;
    const evict = () => {
        if (factoryCache!.get(cacheKey) === opened) factoryCache!.delete(cacheKey);
    };
    const opened = new Promise<IDBDatabase>((resolve, reject) => {
        const request = idbFactory.open(dbName, 1);
        request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains(storeName)) {
                db.createObjectStore(storeName, {keyPath: 'id'});
            }
        };
        request.onsuccess = () => {
            const db = request.result;
            db.onclose = evict;
            db.onversionchange = () => {
                db.close();
                evict();
            };
            resolve(db);
        };
        request.onerror = () => {
            evict();
            reject(request.error ?? new Error('无法打开密钥保险库'));
        };
    });
    factoryCache.set(cacheKey, opened);
    return opened;
}

async function withIdbStore<T>(
    idbFactory: IDBFactory | undefined,
    dbName: string,
    storeName: string,
    mode: IDBTransactionMode,
    run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<{ok: true; value: T} | {ok: false; value: null}> {
    if (!idbFactory) return {ok: false, value: null};
    try {
        const db = await getCachedIdbConnection(idbFactory, dbName, storeName);
        const value = await new Promise<T>((resolve, reject) => {
            const tx = db.transaction(storeName, mode);
            const request = run(tx.objectStore(storeName));
            if (mode === 'readwrite') {
                let result!: T;
                request.onsuccess = () => { result = request.result; };
                request.onerror = () => reject(request.error ?? new Error('密钥保险库读写失败'));
                tx.oncomplete = () => resolve(result);
                tx.onerror = () => reject(tx.error ?? new Error('密钥保险库事务失败'));
                tx.onabort = () => reject(tx.error ?? new Error('密钥保险库事务已中止'));
            } else {
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error ?? new Error('密钥保险库读写失败'));
            }
        });
        return {ok: true, value};
    } catch {
        return {ok: false, value: null};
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
        await withIdbStore(
            idbFactory,
            FLUENTREAD_CLOUD_SESSION_WRAP_DB_NAME,
            FLUENTREAD_CLOUD_SESSION_WRAP_STORE_NAME,
            'readwrite',
            store => store.delete(FLUENTREAD_CLOUD_KEY_RECORD_ID),
        );
        if (!ports.sessionStorage) return;
        try {
            await ports.sessionStorage.remove(FLUENTREAD_CLOUD_SESSION_VMK_KEY);
        } catch {
            // 浏览器限制 session 存储时仅清理内存状态。
        }
    }

    async function clearDevice(): Promise<void> {
        await withIdbStore(
            idbFactory,
            FLUENTREAD_CLOUD_KEY_DB_NAME,
            FLUENTREAD_CLOUD_KEY_STORE_NAME,
            'readwrite',
            store => store.delete(FLUENTREAD_CLOUD_KEY_RECORD_ID),
        );
    }

    async function readDeviceRecord(): Promise<StoredVaultKeyEntry | null> {
        const res = await withIdbStore<IdbVmkRecord | undefined>(
            idbFactory,
            FLUENTREAD_CLOUD_KEY_DB_NAME,
            FLUENTREAD_CLOUD_KEY_STORE_NAME,
            'readonly',
            store => store.get(FLUENTREAD_CLOUD_KEY_RECORD_ID),
        );
        const record = res.value;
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
        const raw = rawMap?.[FLUENTREAD_CLOUD_SESSION_VMK_KEY] as Partial<SessionWrappedVmkRecord> | undefined;
        if (
            !raw
            || raw.version !== 2
            || !isValidBinding(raw)
            || typeof raw.ivB64 !== 'string'
            || typeof raw.wrappedVmkB64 !== 'string'
            || typeof raw.savedAt !== 'number'
        ) {
            return null;
        }
        const wrapRes = await withIdbStore<SessionWrapRecord | undefined>(
            idbFactory,
            FLUENTREAD_CLOUD_SESSION_WRAP_DB_NAME,
            FLUENTREAD_CLOUD_SESSION_WRAP_STORE_NAME,
            'readonly',
            store => store.get(FLUENTREAD_CLOUD_KEY_RECORD_ID),
        );
        const wrapRecord = wrapRes.value;
        if (
            !wrapRecord
            || !isValidBinding(wrapRecord)
            || !wrapRecord.wrapKey
            || !matchesBinding(wrapRecord, raw)
            || wrapRecord.keyWrapVersion !== raw.keyWrapVersion
        ) {
            return null;
        }
        const cryptoApi = ports.cryptoRuntime?.crypto ?? globalThis.crypto;
        if (!cryptoApi?.subtle) return null;
        let iv: Uint8Array<ArrayBuffer>;
        let ciphertext: Uint8Array<ArrayBuffer>;
        try {
            iv = decodeBase64(raw.ivB64, VAULT_GCM_IV_BYTES);
            ciphertext = decodeBase64(raw.wrappedVmkB64, VAULT_VMK_BYTES + VAULT_GCM_TAG_BYTES);
        } catch {
            return null;
        }
        let decrypted: ArrayBuffer;
        try {
            decrypted = await cryptoApi.subtle.decrypt(
                {
                    name: 'AES-GCM',
                    iv,
                    additionalData: buildSessionWrapAad(raw),
                    tagLength: 128,
                },
                wrapRecord.wrapKey,
                ciphertext,
            );
        } catch {
            return null;
        }
        const rawVmk = new Uint8Array(decrypted);
        try {
            const vmkKey = await importVmkCryptoKey(rawVmk, ports.cryptoRuntime);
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
            rawVmk.fill(0);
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
            await withIdbStore(
                idbFactory,
                FLUENTREAD_CLOUD_KEY_DB_NAME,
                FLUENTREAD_CLOUD_KEY_STORE_NAME,
                'readwrite',
                storeApi => storeApi.put(record),
            );
            memoryEntry = {...params.binding, vmkKey: params.vmkKey, mode: 'device', savedAt};
            return;
        }
        // session 模式：先清空设备态与旧会话分片，再使用不可导出会话包装密钥加密 VMK，仅将密文写入受信任 storage.session。
        await clearDevice();
        await clearSession();
        memoryEntry = {...params.binding, vmkKey: params.vmkKey, mode: 'session', savedAt};
        const cryptoApi = ports.cryptoRuntime?.crypto ?? globalThis.crypto;
        if (
            ports.sessionStorage
            && idbFactory
            && cryptoApi?.subtle
            && params.rawVmk
            && params.rawVmk.byteLength === VAULT_VMK_BYTES
        ) {
            try {
                if (typeof ports.sessionStorage.setAccessLevel === 'function') {
                    await ports.sessionStorage.setAccessLevel({accessLevel: 'TRUSTED_CONTEXTS'});
                }
                const wrapKey = await cryptoApi.subtle.generateKey(
                    {name: 'AES-GCM', length: 256},
                    false,
                    ['encrypt', 'decrypt'],
                );
                const iv = new Uint8Array(new ArrayBuffer(VAULT_GCM_IV_BYTES));
                cryptoApi.getRandomValues(iv);
                const rawCopy = new Uint8Array(new ArrayBuffer(params.rawVmk.byteLength));
                rawCopy.set(params.rawVmk);
                let encrypted: ArrayBuffer;
                try {
                    encrypted = await cryptoApi.subtle.encrypt(
                        {
                            name: 'AES-GCM',
                            iv,
                            additionalData: buildSessionWrapAad(params.binding),
                            tagLength: 128,
                        },
                        wrapKey,
                        rawCopy,
                    );
                } finally {
                    rawCopy.fill(0);
                }
                const wrapRecord: SessionWrapRecord = {
                    id: FLUENTREAD_CLOUD_KEY_RECORD_ID,
                    ...params.binding,
                    wrapKey,
                    savedAt,
                };
                const savedWrap = await withIdbStore(
                    idbFactory,
                    FLUENTREAD_CLOUD_SESSION_WRAP_DB_NAME,
                    FLUENTREAD_CLOUD_SESSION_WRAP_STORE_NAME,
                    'readwrite',
                    storeApi => storeApi.put(wrapRecord),
                );
                if (!savedWrap.ok) return;
                const record: SessionWrappedVmkRecord = {
                    version: 2,
                    ...params.binding,
                    ivB64: encodeBase64(iv),
                    wrappedVmkB64: encodeBase64(new Uint8Array(encrypted)),
                    savedAt,
                };
                await ports.sessionStorage.set({[FLUENTREAD_CLOUD_SESSION_VMK_KEY]: record});
            } catch {
                // 会话分片写入失败时清理残留包装密钥并仅保留在后台内存，绝不降级到明文或磁盘持久 VMK。
                await clearSession();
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
