/**
 * @file src/platform/storage/configRepository.ts
 *
 * 文件职责：在扩展后台的专属 IndexedDB 中持久化加密配置记录，隔离敏感键明文缓存，并支持每安装独立持久密钥（v2）与旧版（v1）记录的透明兼容升级。
 * 主要内容：定义 FluentReadConfiguration Dexie 数据库、基于 browser.storage.local 的每安装 256 位随机持久密钥提供器、敏感键分类与写删明文缓存驱逐、单键读写删除与密文条件提交、多键原子提交、迁移快照导入，以及只清理原密文的会话失效处理。
 * 模块边界：本文件只拥有扩展 IndexedDB 与加密记录不变量，不读取旧配置明文键、不发送 runtime 消息、不归一化 Config；旧数据迁移和跨上下文代理由 configStorage 负责编排。
 */

import Dexie, {type Table} from 'dexie';
import {isPolicyConfigKeyName, isSensitiveConfigKey as isSensitiveFieldKey} from '@/src/core/config/sensitiveKeys';
import {bytesToBase64} from '@/src/shared/function/base64';
import {
    CONFIG_ENCRYPTION_LEGACY_VERSION,
    CONFIG_ENCRYPTION_VERSION,
    FLUENTREAD_CONFIG_ENCRYPTION_KEY,
    decryptConfigValue,
    encryptConfigValue,
    invalidateDecryptedConfigCache,
    type ConfigEncryptionVersion,
    type DecryptConfigValueOptions,
    type EncryptConfigValueOptions,
    type EncryptedConfigPayload,
} from './configEncryption';

export const CONFIG_DATABASE_NAME = 'FluentReadConfiguration' as const;
export const CONFIG_DATABASE_VERSION = 1 as const;
export const CONFIG_PERSISTENT_KEY_MATERIAL_STORAGE_KEY = 'fluentread:configIndexedDbPersistentKeyMaterial:v2' as const;

export interface EncryptedConfigRecord {
    key: string;
    payload: EncryptedConfigPayload;
    updatedAt: number;
}

export type ConfigValueEncryptor = (
    value: unknown,
    keyMaterial?: string,
    additionalData?: string,
    options?: EncryptConfigValueOptions,
) => Promise<EncryptedConfigPayload>;
export type ConfigValueDecryptor = (
    value: unknown,
    keyMaterial?: string,
    additionalData?: string,
    options?: DecryptConfigValueOptions,
) => Promise<unknown>;

export interface PersistentKeyStorageArea {
    get(keys: string): Promise<Record<string, unknown>>;
    set(items: Record<string, unknown>): Promise<void>;
}

export interface EncryptedConfigRepositoryOptions {
    database?: FluentReadConfigDatabase;
    encrypt?: ConfigValueEncryptor;
    decrypt?: ConfigValueDecryptor;
    getSessionKeyMaterial?: () => Promise<string>;
    getPersistentKeyMaterial?: () => Promise<string | null>;
    now?: () => number;
    warn?: (message: string, error: unknown) => void;
}

export class FluentReadConfigDatabase extends Dexie {
    records!: Table<EncryptedConfigRecord, string>;

    constructor(name: string = CONFIG_DATABASE_NAME) {
        super(name);
        this.version(CONFIG_DATABASE_VERSION).stores({
            records: '&key, updatedAt',
        });
    }
}

const SENSITIVE_CONFIG_KEY_EXACT = new Set<string>([
    'local:credentials',
    'local:webdavBackupConnection',
    'local:githubGistConnection',
    'local:fluentReadCloudSyncState',
]);

const SENSITIVE_CONFIG_KEY_PREFIXES = [
    'session:',
    'local:cloudSyncCustomPassphrase:',
] as const;

const SENSITIVE_CONFIG_KEY_PATTERN = /(?:credential|passphrase|secret|token|password|apikey|api_key|privatekey|private_key)/iu;

function isSessionKey(key: string): boolean {
    return key.startsWith('session:');
}

export function isSensitiveConfigKey(key: string): boolean {
    if (SENSITIVE_CONFIG_KEY_EXACT.has(key)) return true;
    if (SENSITIVE_CONFIG_KEY_PREFIXES.some(prefix => key.startsWith(prefix))) return true;
    const recordName = key.slice(key.indexOf(':') + 1);
    if (!recordName.includes(':') && isPolicyConfigKeyName(recordName)) return false;
    return isSensitiveFieldKey(recordName) || SENSITIVE_CONFIG_KEY_PATTERN.test(key);
}

function readStorageLocalArea(root: unknown): PersistentKeyStorageArea | null {
    try {
        const area = (root as {storage?: {local?: Partial<PersistentKeyStorageArea>}} | undefined)?.storage?.local;
        if (!area || typeof area.get !== 'function' || typeof area.set !== 'function') return null;
        return area as PersistentKeyStorageArea;
    } catch {
        return null;
    }
}

function getBrowserLocalStorageArea(): PersistentKeyStorageArea | null {
    const globals = globalThis as {browser?: unknown; chrome?: unknown};
    return readStorageLocalArea(globals.browser) ?? readStorageLocalArea(globals.chrome);
}

function isValidPersistentKeyMaterial(value: unknown): value is string {
    if (typeof value !== 'string') return false;
    try {
        const decoded = atob(value);
        return decoded.length === 32 && btoa(decoded) === value;
    } catch {
        return false;
    }
}

function generatePersistentKeyMaterial(): string {
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(32));
    return bytesToBase64(bytes);
}

export function createBrowserPersistentKeyMaterialProvider(
    getArea: () => PersistentKeyStorageArea | null = getBrowserLocalStorageArea,
): () => Promise<string | null> {
    let cachedArea: PersistentKeyStorageArea | null = null;
    let pending: Promise<string> | null = null;

    return () => {
        const area = getArea();
        if (!area) {
            cachedArea = null;
            pending = null;
            return Promise.resolve(null);
        }
        if (cachedArea === area && pending) return pending;
        cachedArea = area;
        const current = (async () => {
            const stored = await area.get(CONFIG_PERSISTENT_KEY_MATERIAL_STORAGE_KEY);
            const existing = stored?.[CONFIG_PERSISTENT_KEY_MATERIAL_STORAGE_KEY];
            if (existing !== undefined) {
                if (!isValidPersistentKeyMaterial(existing)) {
                    throw new Error('配置持久密钥材料格式损坏');
                }
                return existing;
            }
            const created = generatePersistentKeyMaterial();
            await area.set({[CONFIG_PERSISTENT_KEY_MATERIAL_STORAGE_KEY]: created});
            const verifiedRecord = await area.get(CONFIG_PERSISTENT_KEY_MATERIAL_STORAGE_KEY);
            const verified = verifiedRecord?.[CONFIG_PERSISTENT_KEY_MATERIAL_STORAGE_KEY];
            if (!isValidPersistentKeyMaterial(verified)) {
                throw new Error('配置持久密钥材料写入校验失败');
            }
            return verified;
        })();
        pending = current;
        void current.catch(() => {
            if (pending === current) pending = null;
        });
        return current;
    };
}

function sameEncryptedConfigRecord(
    left: EncryptedConfigRecord | undefined,
    right: EncryptedConfigRecord | undefined,
): boolean {
    if (left === right) return true;
    if (!left || !right) return false;
    const leftSalt = left.payload.version === CONFIG_ENCRYPTION_VERSION ? left.payload.salt : undefined;
    const rightSalt = right.payload.version === CONFIG_ENCRYPTION_VERSION ? right.payload.salt : undefined;
    return left.key === right.key
        && left.updatedAt === right.updatedAt
        && left.payload.format === right.payload.format
        && left.payload.version === right.payload.version
        && left.payload.algorithm === right.payload.algorithm
        && leftSalt === rightSalt
        && left.payload.iv === right.payload.iv
        && left.payload.ciphertext === right.payload.ciphertext;
}

export class EncryptedConfigRepository {
    readonly database: FluentReadConfigDatabase;
    private readonly encrypt: ConfigValueEncryptor;
    private readonly decrypt: ConfigValueDecryptor;
    private readonly getSessionKeyMaterial: () => Promise<string>;
    private readonly getPersistentKeyMaterial: () => Promise<string | null>;
    private readonly now: () => number;
    private readonly warn: (message: string, error: unknown) => void;

    constructor(options: EncryptedConfigRepositoryOptions = {}) {
        this.database = options.database || new FluentReadConfigDatabase();
        this.encrypt = options.encrypt || ((value, keyMaterial, additionalData, encryptOptions) => (
            encryptConfigValue(value, undefined, keyMaterial, additionalData, encryptOptions)
        ));
        this.decrypt = options.decrypt || ((value, keyMaterial, additionalData, decryptOptions) => (
            decryptConfigValue(value, undefined, keyMaterial, additionalData, decryptOptions)
        ));
        this.getSessionKeyMaterial = options.getSessionKeyMaterial || (async () => {
            throw new Error('会话配置记录缺少密钥材料 provider');
        });
        this.getPersistentKeyMaterial = options.getPersistentKeyMaterial || createBrowserPersistentKeyMaterialProvider();
        this.now = options.now || Date.now;
        this.warn = options.warn || ((message, error) => console.warn(message, error));
    }

    private async resolveReadKeyMaterial(key: string, version: number): Promise<string | undefined> {
        if (isSessionKey(key)) {
            return `${FLUENTREAD_CONFIG_ENCRYPTION_KEY}\0${await this.getSessionKeyMaterial()}`;
        }
        if (version === CONFIG_ENCRYPTION_LEGACY_VERSION) return undefined;
        const persistent = await this.getPersistentKeyMaterial();
        return persistent ? `${FLUENTREAD_CONFIG_ENCRYPTION_KEY}\0${persistent}` : undefined;
    }

    private async resolveWriteEncryption(key: string): Promise<{
        keyMaterial: string | undefined;
        version: ConfigEncryptionVersion;
    }> {
        if (isSessionKey(key)) {
            return {
                keyMaterial: `${FLUENTREAD_CONFIG_ENCRYPTION_KEY}\0${await this.getSessionKeyMaterial()}`,
                version: CONFIG_ENCRYPTION_VERSION,
            };
        }
        const persistent = await this.getPersistentKeyMaterial();
        if (persistent) {
            return {
                keyMaterial: `${FLUENTREAD_CONFIG_ENCRYPTION_KEY}\0${persistent}`,
                version: CONFIG_ENCRYPTION_VERSION,
            };
        }
        return {
            keyMaterial: undefined,
            version: CONFIG_ENCRYPTION_LEGACY_VERSION,
        };
    }

    private additionalData(key: string): string {
        return `${this.database.name}\0${key}`;
    }

    private invalidateKeyCache(key: string): void {
        invalidateDecryptedConfigCache(this.additionalData(key));
    }

    private async upgradeLegacyRecordIfAvailable(
        key: string,
        record: EncryptedConfigRecord,
        value: unknown,
    ): Promise<void> {
        try {
            const target = await this.resolveWriteEncryption(key);
            if (target.version !== CONFIG_ENCRYPTION_VERSION) return;
            const payload = await this.encrypt(
                value,
                target.keyMaterial,
                this.additionalData(key),
                {version: target.version},
            );
            const upgraded = await this.database.transaction('rw', this.database.records, async () => {
                const current = await this.database.records.get(key);
                if (!sameEncryptedConfigRecord(current, record)) return false;
                await this.database.records.put({
                    key,
                    payload,
                    updatedAt: record.updatedAt,
                });
                return true;
            });
            if (upgraded) this.invalidateKeyCache(key);
        } catch (error) {
            this.warn(`[FluentRead] 配置记录加密升级到 v2 失败，保留旧密文等待重试: ${key}`, error);
        }
    }

    async has(key: string): Promise<boolean> {
        return (await this.database.records.where(':id').equals(key).count()) > 0;
    }

    async get<T>(key: string): Promise<T | null> {
        const record = await this.database.records.get(key);
        if (!record) return null;
        // storage.session 或持久密钥材料的瞬时读取故障不等于记录失效。密钥材料获取
        // 失败必须保留密文并上抛；只有成功取得材料后认证失败，才按会话策略处理。
        const keyMaterial = await this.resolveReadKeyMaterial(key, record.payload.version);
        let value: T;
        try {
            value = await this.decrypt(
                record.payload,
                keyMaterial,
                this.additionalData(key),
                {cacheable: !isSensitiveConfigKey(key)},
            ) as T;
        } catch (error) {
            // session 随机材料在浏览器会话结束后消失；旧 session 密文应安全失效，
            // 而持久配置的认证或格式错误必须上抛，防止被默认值静默覆盖。
            if (!isSessionKey(key)) throw error;
            // 加解密在事务外等待；期间另一调用可能已提交当前会话的新凭据。
            // 清理必须在写事务中核对原密文，不能删除同键的后续替换记录。
            await this.database.transaction('rw', this.database.records, async () => {
                const current = await this.database.records.get(key);
                if (sameEncryptedConfigRecord(current, record)) {
                    await this.database.records.delete(key);
                }
            });
            this.invalidateKeyCache(key);
            return null;
        }
        if (record.payload.version === CONFIG_ENCRYPTION_LEGACY_VERSION) {
            await this.upgradeLegacyRecordIfAvailable(key, record, value);
        }
        return value;
    }

    async set<T>(key: string, value: T): Promise<void> {
        const target = await this.resolveWriteEncryption(key);
        const payload = await this.encrypt(
            value,
            target.keyMaterial,
            this.additionalData(key),
            {version: target.version},
        );
        await this.database.records.put({key, payload, updatedAt: this.now()});
        this.invalidateKeyCache(key);
    }

    /** 仅在调用者读取的明文仍为当前值时提交，事务内再核对整条原密文记录。 */
    async setIfUnchanged<T>(key: string, expectedValue: unknown, value: T): Promise<boolean> {
        const record = await this.database.records.get(key);
        const actual = record
            ? await this.decrypt(
                record.payload,
                await this.resolveReadKeyMaterial(key, record.payload.version),
                this.additionalData(key),
                {cacheable: !isSensitiveConfigKey(key)},
            )
            : null;
        if (actual !== expectedValue && JSON.stringify(actual) !== JSON.stringify(expectedValue)) return false;
        const target = await this.resolveWriteEncryption(key);
        const payload = await this.encrypt(
            value,
            target.keyMaterial,
            this.additionalData(key),
            {version: target.version},
        );
        const written = await this.database.transaction('rw', this.database.records, async () => {
            const current = await this.database.records.get(key);
            if (!sameEncryptedConfigRecord(current, record)) return false;
            await this.database.records.put({key, payload, updatedAt: this.now()});
            return true;
        });
        if (written) this.invalidateKeyCache(key);
        return written;
    }

    /**
     * 配置、凭据与清理操作先在事务外完成全部加密，再作为一个 IndexedDB 提交。
     * 浏览器在任意单条写入之间终止后台时，不会留下跨记录的新旧配置组合。
     */
    async commitChanges(
        entries: ReadonlyMap<string, unknown>,
        removeKeys: readonly string[] = [],
    ): Promise<void> {
        const encryptedEntries = await Promise.all([...entries].map(async ([key, value]) => {
            const target = await this.resolveWriteEncryption(key);
            return {
                key,
                payload: await this.encrypt(
                    value,
                    target.keyMaterial,
                    this.additionalData(key),
                    {version: target.version},
                ),
                updatedAt: this.now(),
            };
        }));
        const removals = [...new Set(removeKeys)].filter(key => !entries.has(key));
        await this.database.transaction('rw', this.database.records, async () => {
            if (encryptedEntries.length) await this.database.records.bulkPut(encryptedEntries);
            if (removals.length) await this.database.records.bulkDelete(removals);
        });
        for (const key of entries.keys()) this.invalidateKeyCache(key);
        for (const key of removals) this.invalidateKeyCache(key);
    }

    async remove(key: string): Promise<void> {
        await this.database.records.delete(key);
        this.invalidateKeyCache(key);
    }

    /**
     * 在同一个写事务内再次检查主记录或迁移标记，只允许一个完整迁移快照胜出。
     * 即使旧快照没有主配置，两个后台实例也不能逐键拼接或覆盖彼此的数据。
     */
    async importMigrationSnapshotIfAuthorityMissing(
        authorityKeys: readonly string[],
        entries: ReadonlyMap<string, unknown>,
        managedKeys: readonly string[],
    ): Promise<boolean> {
        const encryptedEntries = await Promise.all([...entries].map(async ([key, value]) => {
            const target = await this.resolveWriteEncryption(key);
            return {
                key,
                payload: await this.encrypt(
                    value,
                    target.keyMaterial,
                    this.additionalData(key),
                    {version: target.version},
                ),
                updatedAt: this.now(),
            };
        }));
        const removals = [...new Set(managedKeys)].filter(key => !entries.has(key));
        const imported = await this.database.transaction('rw', this.database.records, async () => {
            const existingAuthority = await this.database.records.bulkGet([...new Set(authorityKeys)]);
            if (existingAuthority.some(record => record !== undefined)) return false;
            await this.database.records.bulkDelete(removals);
            await this.database.records.bulkPut(encryptedEntries);
            return true;
        });
        if (imported) {
            for (const key of entries.keys()) this.invalidateKeyCache(key);
            for (const key of removals) this.invalidateKeyCache(key);
        }
        return imported;
    }
}
