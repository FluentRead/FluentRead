import 'fake-indexeddb/auto';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    CONFIG_ENCRYPTION_LEGACY_VERSION,
    CONFIG_ENCRYPTION_VERSION,
    FLUENTREAD_CONFIG_ENCRYPTION_KEY,
    decryptConfigValue,
    encryptConfigValue,
} from '@/src/platform/storage/configEncryption';
import {
    CONFIG_PERSISTENT_KEY_MATERIAL_STORAGE_KEY,
    EncryptedConfigRepository,
    FluentReadConfigDatabase,
    createBrowserPersistentKeyMaterialProvider,
    isSensitiveStorageKey,
    type ConfigValueEncryptor,
    type PersistentKeyStorageArea,
} from '@/src/platform/storage/configRepository';

const databases: FluentReadConfigDatabase[] = [];

function createDatabase() {
    const database = new FluentReadConfigDatabase(`FluentReadConfiguration-test-${crypto.randomUUID()}`);
    databases.push(database);
    return database;
}

function createRepository(options: {
    session?: string;
    now?: () => number;
    encrypt?: ConfigValueEncryptor;
} = {}) {
    const database = createDatabase();
    return new EncryptedConfigRepository({
        database,
        getSessionKeyMaterial: async () => options.session || 'session-material-a',
        now: options.now,
        encrypt: options.encrypt,
    });
}

afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await Promise.all(databases.splice(0).map(async database => {
        database.close();
        await database.delete();
    }));
});

describe('加密配置 IndexedDB repository', () => {
    it('完整配置明文往返，但 IndexedDB 原始记录不包含凭据和角色文本', async () => {
        const repository = createRepository({now: () => 1234});
        const config = {
            on: true,
            token: {openai: 'sk-idb-sensitive-sentinel'},
            user_role: {openai: 'user-role-sensitive-sentinel'},
            system_role: {openai: 'system-role-sensitive-sentinel'},
            proxy: {openai: 'https://proxy.example.test'},
        };

        expect(await repository.has('local:config')).toBe(false);
        await repository.set('local:config', config);

        await expect(repository.get('local:config')).resolves.toEqual(config);
        expect(await repository.has('local:config')).toBe(true);
        const raw = await repository.database.records.get('local:config');
        expect(raw).toMatchObject({key: 'local:config', updatedAt: 1234});
        expect(JSON.stringify(raw)).not.toContain('sk-idb-sensitive-sentinel');
        expect(JSON.stringify(raw)).not.toContain('user-role-sensitive-sentinel');
        expect(JSON.stringify(raw)).not.toContain('system-role-sensitive-sentinel');

        await repository.remove('local:config');
        await expect(repository.get('local:config')).resolves.toBeNull();
    });

    it('AAD 绑定数据库与记录键，交换两条合法密文也无法读取', async () => {
        const repository = createRepository();
        await repository.set('local:config', {marker: 'config'});
        await repository.set('local:credentials', {marker: 'credentials'});
        const configRecord = await repository.database.records.get('local:config');
        expect(configRecord).toBeDefined();

        await repository.database.records.put({
            ...configRecord!,
            key: 'local:credentials',
        });

        await expect(repository.get('local:credentials')).rejects.toThrow('配置密文校验失败');
    });

    it('会话随机材料相同时跨 worker 可读，变化后自动失效且不影响持久记录', async () => {
        const first = createRepository({session: 'browser-session-a'});
        await first.set('session:credentials', {token: 'session-only-secret'});
        await first.set('local:credentials', {token: 'persistent-secret'});
        const database = first.database;

        const sameSession = new EncryptedConfigRepository({
            database,
            getSessionKeyMaterial: async () => 'browser-session-a',
        });
        await expect(sameSession.get('session:credentials')).resolves.toEqual({token: 'session-only-secret'});

        const nextSession = new EncryptedConfigRepository({
            database,
            getSessionKeyMaterial: async () => 'browser-session-b',
        });
        await expect(nextSession.get('session:credentials')).resolves.toBeNull();
        await expect(nextSession.get('local:credentials')).resolves.toEqual({token: 'persistent-secret'});
        expect(await database.records.get('session:credentials')).toBeUndefined();
    });

    it('未注入会话材料时拒绝 session 记录，持久记录仍可正常读写', async () => {
        const database = createDatabase();
        const repository = new EncryptedConfigRepository({database});
        await expect(repository.set('session:test', {value: 1})).rejects.toThrow('缺少密钥材料 provider');
        await repository.set('local:test', {value: 1});
        await expect(repository.get('local:test')).resolves.toEqual({value: 1});
    });

    it('会话密钥材料瞬时读取失败时上抛但不删除仍可恢复的密文', async () => {
        const first = createRepository({session: 'browser-session-a'});
        await first.set('session:credentials', {token: 'recoverable-secret'});
        const unavailable = new EncryptedConfigRepository({
            database: first.database,
            getSessionKeyMaterial: async () => { throw new Error('storage.session unavailable'); },
        });
        await expect(unavailable.get('session:credentials')).rejects.toThrow('storage.session unavailable');
        expect(await first.database.records.get('session:credentials')).toBeDefined();
        await expect(first.get('session:credentials')).resolves.toEqual({token: 'recoverable-secret'});
    });

    it('主记录缺失时以完整迁移快照替换受管残留，主记录存在时整批放弃', async () => {
        const repository = createRepository();
        await repository.set('local:configHistory', {snapshot: 'orphaned'});
        await repository.set('local:credentials', {snapshot: 'orphaned-secret'});

        await expect(repository.importMigrationSnapshotIfAuthorityMissing(
            ['local:config', 'meta:migration'],
            new Map([
                ['local:config', {snapshot: 'legacy-a'}],
                ['local:configHistory', {snapshot: 'legacy-a'}],
            ]),
            ['local:config', 'local:configHistory', 'local:credentials'],
        )).resolves.toBe(true);
        await expect(repository.get('local:config')).resolves.toEqual({snapshot: 'legacy-a'});
        await expect(repository.get('local:configHistory')).resolves.toEqual({snapshot: 'legacy-a'});
        await expect(repository.get('local:credentials')).resolves.toBeNull();

        await expect(repository.importMigrationSnapshotIfAuthorityMissing(
            ['local:config', 'meta:migration'],
            new Map([
                ['local:config', {snapshot: 'legacy-b'}],
                ['local:credentials', {snapshot: 'legacy-b'}],
            ]),
            ['local:config', 'local:configHistory', 'local:credentials'],
        )).resolves.toBe(false);
        await expect(repository.get('local:config')).resolves.toEqual({snapshot: 'legacy-a'});
        await expect(repository.get('local:configHistory')).resolves.toEqual({snapshot: 'legacy-a'});
        await expect(repository.get('local:credentials')).resolves.toBeNull();
    });

    it('两个迁移实例并发提交时只允许一个完整快照胜出', async () => {
        const database = createDatabase();
        const first = new EncryptedConfigRepository({database});
        const second = new EncryptedConfigRepository({database});
        const managedKeys = ['local:config', 'local:configHistory', 'local:credentials'];
        const snapshot = (id: string) => new Map<string, unknown>([
            ['local:config', {id}],
            ['local:configHistory', {id}],
            ['local:credentials', {id}],
        ]);

        const results = await Promise.all([
            first.importMigrationSnapshotIfAuthorityMissing(['local:config'], snapshot('first'), managedKeys),
            second.importMigrationSnapshotIfAuthorityMissing(['local:config'], snapshot('second'), managedKeys),
        ]);

        expect(results.sort()).toEqual([false, true]);
        const config = await first.get<{id: string}>('local:config');
        const history = await first.get<{id: string}>('local:configHistory');
        const credentials = await first.get<{id: string}>('local:credentials');
        expect(config?.id).toMatch(/^(first|second)$/);
        expect(history?.id).toBe(config?.id);
        expect(credentials?.id).toBe(config?.id);
    });

    it('两个无主配置快照并发迁移时由 marker 阻止第二批覆盖', async () => {
        const database = createDatabase();
        const first = new EncryptedConfigRepository({database});
        const second = new EncryptedConfigRepository({database});
        const authorityKeys = ['local:config', 'meta:migration'];
        const managedKeys = ['local:configHistory', 'local:credentials', 'meta:migration'];
        const snapshot = (id: string) => new Map<string, unknown>([
            ['local:configHistory', {id}],
            ['local:credentials', {id}],
            ['meta:migration', {id}],
        ]);

        const results = await Promise.all([
            first.importMigrationSnapshotIfAuthorityMissing(authorityKeys, snapshot('first'), managedKeys),
            second.importMigrationSnapshotIfAuthorityMissing(authorityKeys, snapshot('second'), managedKeys),
        ]);

        expect(results.sort()).toEqual([false, true]);
        const history = await first.get<{id: string}>('local:configHistory');
        const credentials = await first.get<{id: string}>('local:credentials');
        const marker = await first.get<{id: string}>('meta:migration');
        expect(history?.id).toMatch(/^(first|second)$/);
        expect(credentials?.id).toBe(history?.id);
        expect(marker?.id).toBe(history?.id);
    });

    it('把配置、凭据写入和旧凭据删除作为一个事务提交', async () => {
        const repository = createRepository();
        await repository.set('local:config', {revision: 1});
        await repository.set('local:credentials', {token: 'old-persistent-secret'});

        await repository.commitChanges(new Map([
            ['local:config', {revision: 2}],
            ['session:credentials', {token: 'new-session-secret'}],
        ]), ['local:credentials', 'local:credentials', 'local:config']);

        await expect(repository.get('local:config')).resolves.toEqual({revision: 2});
        await expect(repository.get('session:credentials')).resolves.toEqual({token: 'new-session-secret'});
        await expect(repository.get('local:credentials')).resolves.toBeNull();
        await repository.commitChanges(new Map(), []);
        expect(await repository.database.records.count()).toBe(2);
    });

    it('批量提交任一加密失败时保留全部旧记录', async () => {
        let fail = false;
        const repository = createRepository({
            encrypt: async (value, keyMaterial, additionalData) => {
                if (fail && (value as {revision?: number}).revision === 2) throw new Error('commit encryption failed');
                return encryptConfigValue(value, undefined, keyMaterial, additionalData);
            },
        });
        await repository.set('local:config', {revision: 1});
        await repository.set('local:credentials', {token: 'existing-secret'});
        fail = true;

        await expect(repository.commitChanges(new Map([
            ['local:config', {revision: 2}],
            ['session:credentials', {token: 'new-secret'}],
        ]), ['local:credentials'])).rejects.toThrow('commit encryption failed');
        await expect(repository.get('local:config')).resolves.toEqual({revision: 1});
        await expect(repository.get('local:credentials')).resolves.toEqual({token: 'existing-secret'});
        await expect(repository.get('session:credentials')).resolves.toBeNull();
    });

    it('批量迁移任一加密失败时不留下半套记录', async () => {
        const repository = createRepository({
            encrypt: async (value, keyMaterial, additionalData) => {
                if ((value as {fail?: boolean}).fail) throw new Error('encrypt failed');
                return encryptConfigValue(value, undefined, keyMaterial, additionalData);
            },
        });

        await expect(repository.importMigrationSnapshotIfAuthorityMissing(['local:config'], new Map([
            ['local:config', {on: true}],
            ['local:configHistory', {fail: true}],
        ]), ['local:config', 'local:configHistory'])).rejects.toThrow('encrypt failed');
        expect(await repository.database.records.count()).toBe(0);
    });

    it('持久记录密文损坏时 fail closed，不删除或回退为默认值', async () => {
        const repository = createRepository();
        await repository.set('local:config', {on: true});
        const record = await repository.database.records.get('local:config');
        await repository.database.records.put({
            ...record!,
            payload: {...record!.payload, version: 99 as 1},
        });

        await expect(repository.get('local:config')).rejects.toThrow('配置密文格式无效');
        expect(await repository.has('local:config')).toBe(true);
    });

    it('setIfUnchanged 覆盖首次写入、明文校验失败、并发密文变更与一致提交，会话清理不误删新密文', async () => {
        const repository = createRepository({now: () => 2000});

        // 首次写入：当前不存在记录（null -> value）
        await expect(repository.setIfUnchanged('local:cas', {v: 1}, {v: 2})).resolves.toBe(false);
        await expect(repository.setIfUnchanged('local:cas', null, {v: 1})).resolves.toBe(true);
        await expect(repository.get('local:cas')).resolves.toEqual({v: 1});

        // 明文一致时更新成功；期望值不匹配时拒绝
        await expect(repository.setIfUnchanged('local:cas', {v: 999}, {v: 3})).resolves.toBe(false);
        await expect(repository.setIfUnchanged('local:cas', {v: 1}, {v: 2})).resolves.toBe(true);
        await expect(repository.get('local:cas')).resolves.toEqual({v: 2});

        // 加密期间发生并发覆盖时，事务内核对密文记录发现变化并拒绝提交
        const racingDb = createDatabase();
        const racingRepo = new EncryptedConfigRepository({
            database: racingDb,
            now: () => 3000,
            encrypt: async (value, keyMaterial, additionalData) => {
                if ((value as {v?: number}).v === 10) {
                    const concurrent = await encryptConfigValue({v: 99}, undefined, keyMaterial, additionalData);
                    await racingDb.records.put({key: 'local:race', payload: concurrent, updatedAt: 3001});
                }
                return encryptConfigValue(value, undefined, keyMaterial, additionalData);
            },
        });
        await racingRepo.set('local:race', {v: 1});
        await expect(racingRepo.setIfUnchanged('local:race', {v: 1}, {v: 10})).resolves.toBe(false);
        await expect(racingRepo.get('local:race')).resolves.toEqual({v: 99});

        // 首次插入期间并发写入新记录时，事务内核对发现从空变非空并拒绝覆盖
        const insertRaceDb = createDatabase();
        const insertRaceRepo = new EncryptedConfigRepository({
            database: insertRaceDb,
            now: () => 3100,
            encrypt: async (value, keyMaterial, additionalData) => {
                const concurrent = await encryptConfigValue({v: 77}, undefined, keyMaterial, additionalData);
                await insertRaceDb.records.put({key: 'local:insert-race', payload: concurrent, updatedAt: 3101});
                return encryptConfigValue(value, undefined, keyMaterial, additionalData);
            },
        });
        await expect(insertRaceRepo.setIfUnchanged('local:insert-race', null, {v: 1})).resolves.toBe(false);
        await expect(insertRaceRepo.get('local:insert-race')).resolves.toEqual({v: 77});

        // 会话记录解密失败期间若已被并发写入替换，不得误删新会话记录
        const sessionDb = createDatabase();
        const writer = new EncryptedConfigRepository({
            database: sessionDb,
            getSessionKeyMaterial: async () => 'session-old',
            now: () => 4000,
        });
        await writer.set('session:credentials', {token: 'old'});
        const reader = new EncryptedConfigRepository({
            database: sessionDb,
            getSessionKeyMaterial: async () => 'session-new',
            decrypt: async () => {
                await sessionDb.records.put({
                    key: 'session:credentials',
                    payload: await encryptConfigValue(
                        {token: 'fresh'},
                        undefined,
                        undefined,
                        `${sessionDb.name}\0session:credentials`,
                    ),
                    updatedAt: 4001,
                });
                throw new Error('stale session');
            },
        });
        await expect(reader.get('session:credentials')).resolves.toBeNull();
        expect((await sessionDb.records.get('session:credentials'))?.updatedAt).toBe(4001);
    });

    it('通过 browser.storage.local 维护每安装随机 256 位持久密钥并写入 v2 密文，旧固定密钥无法离线解密', async () => {
        const localStore = new Map<string, unknown>();
        const localArea: PersistentKeyStorageArea = {
            get: vi.fn(async (key: string) => (localStore.has(key) ? {[key]: localStore.get(key)} : {})),
            set: vi.fn(async (items: Record<string, unknown>) => {
                for (const [k, v] of Object.entries(items)) localStore.set(k, v);
            }),
        };
        vi.stubGlobal('browser', {storage: {local: localArea}});

        const db = createDatabase();
        const repo = new EncryptedConfigRepository({database: db, now: () => 5000});
        await repo.set('local:credentials', {token: {openai: 'sk-v2-install-secret'}});
        await repo.set('local:webdavBackupConnection', {username: 'u', password: 'pw'});
        await repo.set('local:cloudSyncCustomPassphrase:webdav', {version: 1, passphrase: 'Master-E2EE-Password!'});

        const storedKey = localStore.get(CONFIG_PERSISTENT_KEY_MATERIAL_STORAGE_KEY);
        expect(typeof storedKey).toBe('string');
        expect(atob(storedKey as string).length).toBe(32);
        // 首次生成后命中单飞缓存，多次写入不重复读 storage.local
        expect(localArea.get).toHaveBeenCalledTimes(2);
        expect(localArea.set).toHaveBeenCalledTimes(1);

        const rawCred = await db.records.get('local:credentials');
        expect(rawCred?.payload.version).toBe(CONFIG_ENCRYPTION_VERSION);
        expect('salt' in rawCred!.payload).toBe(true);
        // 仅凭公开固定密钥无法解出 v2 凭据密文
        await expect(decryptConfigValue(
            rawCred!.payload,
            undefined,
            FLUENTREAD_CONFIG_ENCRYPTION_KEY,
            `${db.name}\0local:credentials`,
        )).rejects.toThrow('配置密文校验失败');

        // 模拟 Service Worker 重启后的新实例，同一 storage.local 密钥正常解密
        const restartedRepo = new EncryptedConfigRepository({database: db});
        await expect(restartedRepo.get('local:credentials')).resolves.toEqual({token: {openai: 'sk-v2-install-secret'}});
        await expect(restartedRepo.get('local:webdavBackupConnection')).resolves.toEqual({username: 'u', password: 'pw'});
        await expect(restartedRepo.get('local:cloudSyncCustomPassphrase:webdav')).resolves.toEqual({
            version: 1,
            passphrase: 'Master-E2EE-Password!',
        });

        // 更换为另一安装的随机密钥时必须 fail closed，不删除原密文
        const otherInstallRepo = new EncryptedConfigRepository({
            database: db,
            getPersistentKeyMaterial: async () => 'different-install-key-material',
        });
        await expect(otherInstallRepo.get('local:credentials')).rejects.toThrow('配置密文校验失败');
        expect(await db.records.get('local:credentials')).toBeDefined();

        // 无外部密钥时读取 v2 密文同样 fail closed
        const noKeyRepo = new EncryptedConfigRepository({
            database: db,
            getPersistentKeyMaterial: async () => null,
        });
        await expect(noKeyRepo.get('local:credentials')).rejects.toThrow('配置密文校验失败');
    });

    it('兼容读取历史 v1 密文并透明 CAS 升级到 v2，并发写与瞬时故障均不丢数据', async () => {
        const db = createDatabase();
        // 先用旧版 v1 写入持久凭据与公开配置
        const legacyRepo = new EncryptedConfigRepository({
            database: db,
            getPersistentKeyMaterial: async () => null,
            now: () => 6000,
        });
        await legacyRepo.set('local:credentials', {token: {openai: 'sk-legacy-v1-key'}});
        await legacyRepo.set('local:config', {to: 'zh-Hans'});
        await legacyRepo.set('local:casLegacy', {v: 1});
        expect((await db.records.get('local:credentials'))?.payload.version).toBe(CONFIG_ENCRYPTION_LEGACY_VERSION);
        expect((await db.records.get('local:config'))?.payload.version).toBe(CONFIG_ENCRYPTION_LEGACY_VERSION);

        // 升级到支持每安装随机密钥的实例：首次读取 v1 自动透明升级为 v2 并保留原 updatedAt
        const warn = vi.fn();
        const upgradedRepo = new EncryptedConfigRepository({
            database: db,
            getPersistentKeyMaterial: async () => 'upgraded-install-key-material',
            now: () => 7000,
            warn,
        });
        await expect(upgradedRepo.get('local:credentials')).resolves.toEqual({token: {openai: 'sk-legacy-v1-key'}});
        const migratedCred = await db.records.get('local:credentials');
        expect(migratedCred?.payload.version).toBe(CONFIG_ENCRYPTION_VERSION);
        expect(migratedCred?.updatedAt).toBe(6000);
        await expect(upgradedRepo.get('local:credentials')).resolves.toEqual({token: {openai: 'sk-legacy-v1-key'}});

        // setIfUnchanged 在旧 v1 记录上可读取并原子升级为 v2
        await expect(upgradedRepo.setIfUnchanged('local:casLegacy', {v: 1}, {v: 2})).resolves.toBe(true);
        expect((await db.records.get('local:casLegacy'))?.payload.version).toBe(CONFIG_ENCRYPTION_VERSION);
        await expect(upgradedRepo.get('local:casLegacy')).resolves.toEqual({v: 2});

        // 透明升级期间若发生并发写入，CAS 必须放弃覆盖并保留新值
        const raceRepo = new EncryptedConfigRepository({
            database: db,
            getPersistentKeyMaterial: async () => 'upgraded-install-key-material',
            now: () => 8000,
            encrypt: async (value, keyMaterial, additionalData, options) => {
                if ((value as {to?: string}).to === 'zh-Hans') {
                    await db.records.put({
                        key: 'local:config',
                        payload: await encryptConfigValue(
                            {to: 'ja'},
                            undefined,
                            `${FLUENTREAD_CONFIG_ENCRYPTION_KEY}\0upgraded-install-key-material`,
                            additionalData,
                        ),
                        updatedAt: 8001,
                    });
                }
                return encryptConfigValue(value, undefined, keyMaterial, additionalData, options);
            },
        });
        await expect(raceRepo.get('local:config')).resolves.toEqual({to: 'zh-Hans'});
        await expect(upgradedRepo.get('local:config')).resolves.toEqual({to: 'ja'});

        // 透明升级遇到瞬时写入/密钥异常时记录告警，但保留旧 v1 密文且不阻断本次读取
        await legacyRepo.set('local:retryUpgrade', {marker: 'still-readable'});
        const failingUpgradeRepo = new EncryptedConfigRepository({
            database: db,
            getPersistentKeyMaterial: async () => {
                throw new Error('transient storage.local failure');
            },
            warn,
        });
        await expect(failingUpgradeRepo.get('local:retryUpgrade')).resolves.toEqual({marker: 'still-readable'});
        expect(warn).toHaveBeenCalledWith(
            expect.stringContaining('local:retryUpgrade'),
            expect.any(Error),
        );
        expect((await db.records.get('local:retryUpgrade'))?.payload.version).toBe(CONFIG_ENCRYPTION_LEGACY_VERSION);

        // 未传自定义 warn 时回退 console.warn
        const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const defaultWarnRepo = new EncryptedConfigRepository({
            database: db,
            getPersistentKeyMaterial: async () => {
                throw new Error('default warn failure');
            },
        });
        await expect(defaultWarnRepo.get('local:retryUpgrade')).resolves.toEqual({marker: 'still-readable'});
        expect(consoleWarnSpy).toHaveBeenCalled();

        // 历史 session v1 记录也可在同会话内读取并升级为 v2
        const sessionPayloadV1 = await encryptConfigValue(
            {token: 'legacy-session'},
            undefined,
            `${FLUENTREAD_CONFIG_ENCRYPTION_KEY}\0session-same`,
            `${db.name}\0session:credentials`,
            {version: CONFIG_ENCRYPTION_LEGACY_VERSION},
        );
        await db.records.put({key: 'session:credentials', payload: sessionPayloadV1, updatedAt: 6500});
        const sessionRepo = new EncryptedConfigRepository({
            database: db,
            getSessionKeyMaterial: async () => 'session-same',
            getPersistentKeyMaterial: async () => 'upgraded-install-key-material',
        });
        await expect(sessionRepo.get('session:credentials')).resolves.toEqual({token: 'legacy-session'});
        expect((await db.records.get('session:credentials'))?.payload.version).toBe(CONFIG_ENCRYPTION_VERSION);
    });

    it('敏感键禁用明文缓存，写入与删除后立即驱逐公开键明文缓存', async () => {
        expect(isSensitiveStorageKey('local:credentials')).toBe(true);
        expect(isSensitiveStorageKey('local:webdavBackupConnection')).toBe(true);
        expect(isSensitiveStorageKey('local:githubGistConnection')).toBe(true);
        expect(isSensitiveStorageKey('local:fluentReadCloudSyncState')).toBe(true);
        expect(isSensitiveStorageKey('session:credentials')).toBe(true);
        expect(isSensitiveStorageKey('local:cloudSyncCustomPassphrase:google-drive')).toBe(true);
        expect(isSensitiveStorageKey('local:customSecretEntry')).toBe(true);
        expect(isSensitiveStorageKey('local:oauthTokenCache')).toBe(true);
        expect(isSensitiveStorageKey('local:requireApiKey')).toBe(false);
        expect(isSensitiveStorageKey('local:apiKeyRecoveryMs')).toBe(false);
        expect(isSensitiveStorageKey('local:config')).toBe(false);
        expect(isSensitiveStorageKey('local:configHistory')).toBe(false);
        expect(isSensitiveStorageKey('token')).toBe(true);

        const decryptSpy = vi.spyOn(globalThis.crypto.subtle, 'decrypt');
        const db = createDatabase();
        const repo = new EncryptedConfigRepository({
            database: db,
            getPersistentKeyMaterial: async () => 'cache-test-install-key',
        });

        await repo.set('local:credentials', {token: {openai: 'sk-never-cached'}});
        await repo.set('local:fluentReadCloudSyncState', {tokens: {accessToken: 'at', refreshToken: 'rt'}});
        await repo.set('local:config', {to: 'zh-Hans'});
        decryptSpy.mockClear();

        // 敏感键连续两次读取均走真实解密，绝不命中明文缓存
        await expect(repo.get('local:credentials')).resolves.toEqual({token: {openai: 'sk-never-cached'}});
        await expect(repo.get('local:credentials')).resolves.toEqual({token: {openai: 'sk-never-cached'}});
        await expect(repo.get('local:fluentReadCloudSyncState')).resolves.toEqual({tokens: {accessToken: 'at', refreshToken: 'rt'}});
        await expect(repo.get('local:fluentReadCloudSyncState')).resolves.toEqual({tokens: {accessToken: 'at', refreshToken: 'rt'}});
        expect(decryptSpy).toHaveBeenCalledTimes(4);

        // 公开键首次解密后命中明文缓存
        const originalConfigRecord = (await db.records.get('local:config'))!;
        await expect(repo.get('local:config')).resolves.toEqual({to: 'zh-Hans'});
        await expect(repo.get('local:config')).resolves.toEqual({to: 'zh-Hans'});
        expect(decryptSpy).toHaveBeenCalledTimes(5);

        // 更新后驱逐旧明文缓存：即使把旧密文放回也必须重新解密
        await repo.set('local:config', {to: 'en'});
        await db.records.put(originalConfigRecord);
        await expect(repo.get('local:config')).resolves.toEqual({to: 'zh-Hans'});
        expect(decryptSpy).toHaveBeenCalledTimes(6);

        // 删除后同样驱逐明文缓存
        await repo.remove('local:config');
        await db.records.put(originalConfigRecord);
        await expect(repo.get('local:config')).resolves.toEqual({to: 'zh-Hans'});
        expect(decryptSpy).toHaveBeenCalledTimes(7);
    });

    it('createBrowserPersistentKeyMaterialProvider 覆盖 Chrome MV3 chrome.storage.local 回退、损坏槽位 fail closed、校验失败、单飞缓存与竞态恢复', async () => {
        // 无 browser/chrome 时降级为 null
        vi.stubGlobal('browser', undefined);
        vi.stubGlobal('chrome', undefined);
        const defaultProvider = createBrowserPersistentKeyMaterialProvider();
        await expect(defaultProvider()).resolves.toBeNull();

        // Chrome/Edge MV3 仅有 globalThis.chrome.storage.local（无 globalThis.browser）时正常写入并读取 v2
        const chromeStore = new Map<string, unknown>();
        const chromeLocal: PersistentKeyStorageArea = {
            get: vi.fn(async key => (chromeStore.has(key) ? {[key]: chromeStore.get(key)} : {})),
            set: vi.fn(async items => { for (const [k, v] of Object.entries(items)) chromeStore.set(k, v); }),
        };
        vi.stubGlobal('chrome', {storage: {local: chromeLocal}});
        const chromeDb = createDatabase();
        const chromeRepo = new EncryptedConfigRepository({database: chromeDb});
        await chromeRepo.set('local:credentials', {token: {openai: 'sk-chrome-mv3-v2'}});
        const chromeRaw = await chromeDb.records.get('local:credentials');
        expect(chromeRaw?.payload.version).toBe(CONFIG_ENCRYPTION_VERSION);
        expect(chromeStore.has(CONFIG_PERSISTENT_KEY_MATERIAL_STORAGE_KEY)).toBe(true);
        await expect(new EncryptedConfigRepository({database: chromeDb}).get('local:credentials')).resolves.toEqual({
            token: {openai: 'sk-chrome-mv3-v2'},
        });
        vi.stubGlobal('chrome', undefined);

        // browser.storage.local getter 抛同步异常或缺少 get/set 时降级为 null
        vi.stubGlobal('browser', {storage: {get local() { throw new Error('local getter failed'); }}});
        await expect(defaultProvider()).resolves.toBeNull();
        vi.stubGlobal('browser', {storage: {local: {}}});
        await expect(defaultProvider()).resolves.toBeNull();

        // 已有损坏密钥槽位（非字符串、非法 base64、错误长度）必须 fail closed，绝不静默覆盖原槽位
        for (const corrupted of [123, '!!!not-base64!!!', btoa('too-short')]) {
            const store = new Map<string, unknown>([[CONFIG_PERSISTENT_KEY_MATERIAL_STORAGE_KEY, corrupted]]);
            const area: PersistentKeyStorageArea = {
                get: vi.fn(async key => (store.has(key) ? {[key]: store.get(key)} : {})),
                set: vi.fn(async items => { for (const [k, v] of Object.entries(items)) store.set(k, v); }),
            };
            const provider = createBrowserPersistentKeyMaterialProvider(() => area);
            await expect(provider()).rejects.toThrow('配置持久密钥材料格式损坏');
            expect(area.set).not.toHaveBeenCalled();
            expect(store.get(CONFIG_PERSISTENT_KEY_MATERIAL_STORAGE_KEY)).toBe(corrupted);
        }

        // 写入回读校验失败时 fail closed，且重置 pending 允许下次恢复
        let allowPersist = false;
        const flakyStore = new Map<string, unknown>();
        const flakyArea: PersistentKeyStorageArea = {
            get: vi.fn(async key => (flakyStore.has(key) ? {[key]: flakyStore.get(key)} : {})),
            set: vi.fn(async items => {
                if (allowPersist) {
                    for (const [k, v] of Object.entries(items)) flakyStore.set(k, v);
                }
            }),
        };
        const flakyProvider = createBrowserPersistentKeyMaterialProvider(() => flakyArea);
        await expect(flakyProvider()).rejects.toThrow('配置持久密钥材料写入校验失败');
        allowPersist = true;
        const recovered = await flakyProvider();
        expect(typeof recovered).toBe('string');
        expect(await flakyProvider()).toBe(recovered);

        // 切换 area 或回落 null 时清理旧缓存；陈旧失败不覆盖新 area 的 pending
        let rejectOld!: (err: Error) => void;
        let currentArea: PersistentKeyStorageArea | null = {
            get: () => new Promise((_, reject) => { rejectOld = reject; }),
            set: async () => undefined,
        };
        const switchingProvider = createBrowserPersistentKeyMaterialProvider(() => currentArea);
        const stalePromise = switchingProvider();
        const freshStore = new Map<string, unknown>();
        currentArea = {
            get: async key => (freshStore.has(key) ? {[key]: freshStore.get(key)} : {}),
            set: async items => { for (const [k, v] of Object.entries(items)) freshStore.set(k, v); },
        };
        const freshKey = await switchingProvider();
        expect(typeof freshKey).toBe('string');
        rejectOld(new Error('stale area failed'));
        await expect(stalePromise).rejects.toThrow('stale area failed');
        // 新 area 缓存未被旧拒绝清除
        expect(await switchingProvider()).toBe(freshKey);
        currentArea = null;
        await expect(switchingProvider()).resolves.toBeNull();

        // 默认无参构造自动创建默认配置数据库
        const defaultRepo = new EncryptedConfigRepository();
        databases.push(defaultRepo.database);
        expect(defaultRepo.database.name).toBe('FluentReadConfiguration');
    });
});
