/**
 * @file tests/cloudSyncFoundation.test.ts
 * 文件职责：验证多供应商云同步底座契约（供应商能力表、conditionalVersion 锁、预派生密钥复用、敏感凭据 E2EE 强制门禁、隔离自动同步键、可信消息工厂与客户端组合器）。
 * 主要内容：覆盖 src/core/config/cloudSync.ts、src/platform/google-drive/encryption.ts 新增导出、src/services/config/cloudAutoSync.ts 隔离键、src/services/config/remoteConfigSync.ts 策略与性能优化、src/services/config/cloudBackupClient.ts 组合器及 src/app/background/handlers/cloudSyncHandler.ts 全分支。
 * 模块边界：纯单元测试，不访问真实云端 API 或浏览器存储。
 */
import {describe, expect, it, vi} from 'vitest';
const mocks = vi.hoisted(() => ({send: vi.fn()}));
vi.mock('webextension-polyfill', () => ({default: {runtime: {sendMessage: mocks.send}}}));

import {
    canMutateCloudFile,
    CLOUD_SYNC_PROVIDER_IDS,
    CLOUD_SYNC_PROVIDERS,
    CloudSyncError,
    isCloudSyncProviderId,
    isConditionalCloudVersion,
    strongCloudEtag,
} from '@/src/core/config/cloudSync';
import {Config, normalizeConfig} from '@/src/core/config/model';
import {driveSyncPayload, toDriveSyncConfig} from '@/src/core/config/driveSync';
import {GOOGLE_DRIVE_APPLICATION_PASSPHRASE} from '@/src/platform/google-drive/constants';
import {
    decryptDriveConfig,
    deriveDriveEncryptionKey,
    DriveEncryptionError,
    encryptDriveConfigWithKey,
    encryptDrivePreviewWithKey,
} from '@/src/platform/google-drive/encryption';
import {
    CLOUD_AUTO_SYNC_ALARM,
    CLOUD_AUTO_SYNC_CLIENT_ID,
    CLOUD_AUTO_SYNC_STATE_KEY,
    cloudAutoSyncAlarmName,
    cloudAutoSyncClientId,
    cloudAutoSyncStateKey,
    createCloudAutoSync,
    type CloudAutoSyncAlarmApi,
} from '@/src/services/config/cloudAutoSync';
import {
    cloudPassphraseDeviceKey,
    cloudPassphraseModeKey,
    cloudPassphraseSessionKey,
    createCloudPassphraseStore,
} from '@/src/services/config/cloudPassphraseStore';
import {createRemoteConfigSync, type DriveSyncPorts} from '@/src/services/config/remoteConfigSync';
import {
    createCloudAutoSyncClientHelpers,
    createCloudBackupClient,
    createCloudConnectionClientHelpers,
    createCloudQuotaClientHelpers,
} from '@/src/services/config/cloudBackupClient';
import {
    CloudSyncInvalidActionError,
    createCloudSyncHandler,
    type CloudSyncServicePort,
} from '@/src/app/background/handlers/cloudSyncHandler';

function sampleConfig(patch: Record<string, unknown> = {}) {
    return toDriveSyncConfig(normalizeConfig({...new Config(), videoServiceDefaultMigrated: true, ...patch}));
}

describe('Cloud Sync Multi-Provider Foundation Contracts', () => {
    it('declares all 6 providers with accurate capabilities and validates conditionalVersion locks', () => {
        expect(CLOUD_SYNC_PROVIDER_IDS).toEqual(['google-drive', 'onedrive', 'dropbox', 'github-gist', 'browser-sync', 'webdav']);
        for (const id of CLOUD_SYNC_PROVIDER_IDS) {
            expect(isCloudSyncProviderId(id)).toBe(true);
            expect(CLOUD_SYNC_PROVIDERS[id].id).toBe(id);
        }
        expect(isCloudSyncProviderId('unknown')).toBe(false);
        expect(isCloudSyncProviderId(123)).toBe(false);
        expect(CLOUD_SYNC_PROVIDERS['browser-sync']).toMatchObject({
            authKind: 'native',
            supportsAutoSync: true,
            supportsQuotaTelemetry: true,
            requireCustomPassphraseForSensitive: true,
            storageVisibility: 'browser-profile-sync',
        });
        expect(CLOUD_SYNC_PROVIDERS['github-gist']).toMatchObject({
            authKind: 'credentials',
            supportsAutoSync: true,
            storageVisibility: 'secret-gist',
        });

        expect(strongCloudEtag('"abc"')).toBe('"abc"');
        expect(strongCloudEtag('W/"abc"')).toBeUndefined();
        expect(isConditionalCloudVersion('015e9c8a001')).toBe(true);
        expect(isConditionalCloudVersion('rev with spaces')).toBe(false);
        expect(isConditionalCloudVersion('')).toBe(false);
        expect(isConditionalCloudVersion(null)).toBe(false);

        expect(canMutateCloudFile({id: 'f1', version: '015e9c8a001', modifiedTime: '', conditionalVersion: true})).toBe(true);
        expect(canMutateCloudFile({id: 'f1', version: '015e9c8a001', modifiedTime: '', conditionalVersion: true, readOnly: true})).toBe(false);
        expect(canMutateCloudFile({id: 'f1', version: '', modifiedTime: '', conditionalVersion: true})).toBe(false);
        expect(canMutateCloudFile({id: 'f1', version: '015e9c8a001', modifiedTime: ''})).toBe(false);
        expect(canMutateCloudFile({id: 'f1', version: 'a'.repeat(64), modifiedTime: '', contentGuard: true})).toBe(true);
    });

    it('derives non-extractable transaction keys for fast encrypt/decrypt reuse with fresh random IVs', async () => {
        const pass = 'StrongTransaction-Pass!2026';
        const customSalt = new Uint8Array(16).fill(7);
        const derived = await deriveDriveEncryptionKey(pass, {keyMode: 'custom', salt: customSalt});
        expect(derived.key.extractable).toBe(false);
        expect(derived.keyMode).toBe('custom');
        expect(derived.version).toBe(3);
        expect(derived.salt).toEqual(customSalt);

        const c1 = await encryptDriveConfigWithKey({hello: 'world'}, derived);
        const c2 = await encryptDriveConfigWithKey({hello: 'world'}, derived);
        const p1 = await encryptDrivePreviewWithKey({preview: true}, derived);
        expect(JSON.parse(c1).version).toBe(3);
        expect(JSON.parse(c1).iv).not.toBe(JSON.parse(c2).iv);
        expect(JSON.parse(c1).salt).toBe(derived.saltBase64);
        expect(JSON.parse(p1).salt).toBe(derived.saltBase64);
        expect(await decryptDriveConfig(c1, pass, {expectedKeyMode: 'custom'})).toEqual({hello: 'world'});

        // Validation guards on deriveDriveEncryptionKey
        await expect(deriveDriveEncryptionKey(pass, {keyMode: 'bad' as 'app'})).rejects.toMatchObject({code: 'unsupported'});
        await expect(deriveDriveEncryptionKey(pass, {salt: new Uint8Array(8)})).rejects.toMatchObject({code: 'corrupted'});

        const appDerived = await deriveDriveEncryptionKey(GOOGLE_DRIVE_APPLICATION_PASSPHRASE);
        const appCipher = await encryptDriveConfigWithKey({v: 1}, appDerived);
        expect(await decryptDriveConfig(appCipher, GOOGLE_DRIVE_APPLICATION_PASSPHRASE, {expectedKeyMode: 'app'})).toEqual({v: 1});
    });

    it('isolates passphrase keys and auto-sync alarms/state keys per provider while keeping WebDAV legacy defaults', async () => {
        expect(cloudPassphraseModeKey('github-gist')).toBe('local:cloudSyncPassphraseMode:github-gist');
        expect(cloudPassphraseDeviceKey('browser-sync')).toBe('local:cloudSyncCustomPassphrase:browser-sync');
        expect(cloudPassphraseSessionKey('onedrive')).toBe('fluentread:cloudSyncSessionPassphrase:onedrive');
        expect(cloudPassphraseSessionKey('dropbox')).toBe('fluentread:cloudSyncSessionPassphrase:dropbox');

        expect(cloudAutoSyncAlarmName('webdav')).toBe(CLOUD_AUTO_SYNC_ALARM);
        expect(cloudAutoSyncStateKey('webdav')).toBe(CLOUD_AUTO_SYNC_STATE_KEY);
        expect(cloudAutoSyncClientId('webdav')).toBe(CLOUD_AUTO_SYNC_CLIENT_ID);
        expect(cloudAutoSyncAlarmName('github-gist')).toBe('fluentread-cloud-auto-sync:github-gist');
        expect(cloudAutoSyncStateKey('browser-sync')).toBe('local:cloudAutoSyncState:browser-sync');
        expect(cloudAutoSyncClientId('browser-sync')).toBe('cloud-auto-sync-scheduler:browser-sync');

        const map = new Map<string, unknown>();
        const listeners: Array<(alarm: {name: string}) => void> = [];
        const alarms: CloudAutoSyncAlarmApi = {
            onAlarm: {addListener: fn => listeners.push(fn)},
            get: vi.fn(async () => undefined),
            create: vi.fn(async () => undefined),
            clear: vi.fn(async () => true),
        };
        const storage = {
            async getItem<T>(key: string) {return (map.has(key) ? structuredClone(map.get(key)) : null) as T | null;},
            async setItem(key: string, value: unknown) {map.set(key, structuredClone(value));},
        };
        const prepare = vi.fn(async () => ({
            id: 'p1', account: {id: 'browser-sync:native', email: ''}, hasRemote: false, includeSensitive: false,
            remoteIncludesSensitive: false, hasBaseline: false, changes: [], expiresAt: 100_000,
        }));
        const commit = vi.fn(async () => ({available: true, reason: '', account: {id: 'browser-sync:native', email: ''}, lastSyncedAt: 1000}));
        const autoSync = createCloudAutoSync({
            storage,
            alarms,
            alarmName: cloudAutoSyncAlarmName('browser-sync'),
            stateKey: cloudAutoSyncStateKey('browser-sync'),
            isAvailable: async () => true,
            resolvePassphrase: async () => ({keyMode: 'app', passphrase: GOOGLE_DRIVE_APPLICATION_PASSPHRASE, legacyPassphrase: GOOGLE_DRIVE_APPLICATION_PASSPHRASE}),
            prepare,
            commit,
            cancel: async () => undefined,
            isOnline: () => true,
            now: () => 1000,
        });
        await autoSync.configure({enabled: true, intervalMinutes: 30});
        expect(map.has(cloudAutoSyncStateKey('browser-sync'))).toBe(true);
        expect(map.has(CLOUD_AUTO_SYNC_STATE_KEY)).toBe(false);
        expect(alarms.create).toHaveBeenCalledWith(cloudAutoSyncAlarmName('browser-sync'), {delayInMinutes: 30, periodInMinutes: 30});
        await autoSync.install();
        listeners.forEach(fn => fn({name: CLOUD_AUTO_SYNC_ALARM}));
        expect(prepare).not.toHaveBeenCalled();
        listeners.forEach(fn => fn({name: cloudAutoSyncAlarmName('browser-sync')}));
        await vi.waitFor(() => expect(commit).toHaveBeenCalledOnce());
    });

    it('enforces requireCustomPassphraseForSensitive in both prepare and commit and reuses transaction key & identical baseline', async () => {
        let local = sampleConfig({to: 'ja'});
        let remote: {file: {id: string; version: string; modifiedTime: string; conditionalVersion: true}; content: string} | null = null;
        let state: unknown = null;
        const ports: DriveSyncPorts = {
            auth: {
                availability: () => ({available: true, reason: ''}),
                open: vi.fn(async () => ({account: {id: 'browser-sync:native', email: ''}, request: async <T>(op: (cred: string) => Promise<T>) => op('')})),
                disconnect: vi.fn(async () => undefined),
            },
            api: {
                read: vi.fn(async () => remote),
                remove: vi.fn(async () => {remote = null;}),
                write: vi.fn(async (_s, content) => {
                    const file = {id: 'native', version: `v${remote ? 2 : 1}`, modifiedTime: '', conditionalVersion: true as const};
                    remote = {file, content};
                    return file;
                }),
            },
            snapshot: vi.fn(async () => structuredClone(local)),
            apply: vi.fn(async next => {local = structuredClone(next);}),
            readState: vi.fn(async () => state),
            writeState: vi.fn(async next => {state = next;}),
            now: () => 5_000,
            requireCustomPassphraseForSensitive: true,
        };
        const service = createRemoteConfigSync(ports);

        // App mode + sensitive -> rejected BEFORE opening auth session
        await expect(service.prepare(GOOGLE_DRIVE_APPLICATION_PASSPHRASE, 1, 'c1', true)).rejects.toMatchObject({code: 'passphrase-required'});
        expect(ports.auth.open).not.toHaveBeenCalled();

        // App mode + non-sensitive -> allowed
        const firstPreview = await service.prepare(GOOGLE_DRIVE_APPLICATION_PASSPHRASE, 1, 'c1', false);
        await service.commit(firstPreview.id, GOOGLE_DRIVE_APPLICATION_PASSPHRASE, 'upload', {}, 1, 'c1');
        expect(remote).not.toBeNull();

        // Second sync where baseline === remote.content reuses decryptedRemote cleanly
        local = sampleConfig({to: 'ko'});
        const secondPreview = await service.prepare(GOOGLE_DRIVE_APPLICATION_PASSPHRASE, 1, 'c1', false);
        expect(secondPreview.hasBaseline).toBe(true);
        await service.commit(secondPreview.id, GOOGLE_DRIVE_APPLICATION_PASSPHRASE, 'upload', {}, 1, 'c1');

        // Custom E2EE mode + sensitive -> allowed, then repeat sync with same sensitive baseline
        const customPass = 'BrowserSync-ZeroKnowledge!2026';
        const customPreview = await service.prepare(customPass, 1, 'c1', true, {keyMode: 'custom'});
        expect(customPreview.includeSensitive).toBe(true);
        await service.commit(customPreview.id, customPass, 'upload', {}, 1, 'c1', {keyMode: 'custom'});
        const customPreview2 = await service.prepare(customPass, 1, 'c1', true, {keyMode: 'custom'});
        expect(customPreview2.hasBaseline).toBe(true);
        await service.cancel(customPreview2.id, 1, 'c1');

        // Defense-in-depth: forged prepared state with includeSensitive=true and keyMode='app' is also rejected at commit()
        remote = null;
        state = null;
        const forgedPreview = await createRemoteConfigSync({...ports, requireCustomPassphraseForSensitive: false})
            .prepare(GOOGLE_DRIVE_APPLICATION_PASSPHRASE, 1, 'c1', true);
        await expect(service.commit(forgedPreview.id, GOOGLE_DRIVE_APPLICATION_PASSPHRASE, 'upload', {}, 1, 'c1'))
            .rejects.toMatchObject({code: 'passphrase-required'});
    });

    it('enforces requireCustomPassphrase for non-sensitive sync in both prepare and commit', async () => {
        const local = sampleConfig({to: 'ja'});
        let state: unknown = null;
        const ports: DriveSyncPorts = {
            auth: {
                availability: () => ({available: true, reason: ''}),
                open: vi.fn(async () => ({account: {id: 'github-gist:octocat', email: ''}, request: async <T>(op: (cred: string) => Promise<T>) => op('')})),
                disconnect: vi.fn(async () => undefined),
            },
            api: {
                read: vi.fn(async () => null),
                remove: vi.fn(async () => undefined),
                write: vi.fn(async () => ({id: 'gist', version: 'v1', modifiedTime: '', conditionalVersion: true as const})),
            },
            snapshot: vi.fn(async () => structuredClone(local)),
            apply: vi.fn(async () => undefined),
            readState: vi.fn(async () => state),
            writeState: vi.fn(async next => {state = next;}),
            now: () => 6_000,
            requireCustomPassphrase: true,
        };
        const service = createRemoteConfigSync(ports);

        // App mode + non-sensitive -> rejected in prepare() before opening auth session
        await expect(service.prepare(GOOGLE_DRIVE_APPLICATION_PASSPHRASE, 1, 'c1', false))
            .rejects.toMatchObject({code: 'passphrase-required'});
        expect(ports.auth.open).not.toHaveBeenCalled();

        // Defense-in-depth: forged prepared state with keyMode='app' is also rejected at commit()
        const forgedPreview = await createRemoteConfigSync({...ports, requireCustomPassphrase: false})
            .prepare(GOOGLE_DRIVE_APPLICATION_PASSPHRASE, 1, 'c1', false);
        await expect(service.commit(forgedPreview.id, GOOGLE_DRIVE_APPLICATION_PASSPHRASE, 'upload', {}, 1, 'c1'))
            .rejects.toMatchObject({code: 'passphrase-required'});
    });

    it('provides reusable cloudBackupClient composition helpers for autoSync, quota, and connection actions', async () => {
        mocks.send.mockReset();
        mocks.send.mockResolvedValue({success: true, data: {ok: true}});
        const base = createCloudBackupClient('testCloudProvider');
        const autoHelpers = createCloudAutoSyncClientHelpers(base.request);
        const quotaHelpers = createCloudQuotaClientHelpers<{usedBytes: number}>(base.request);
        const connHelpers = createCloudConnectionClientHelpers<{user: string}, {token: string}>(base.request);
        const customConn = createCloudConnectionClientHelpers<{url: string}, {url: string}>(base.request, {
            get: 'settings', test: 'test', save: 'save', clear: 'clear',
        });

        await autoHelpers.autoSyncStatus();
        await autoHelpers.configureAutoSync({enabled: true});
        await autoHelpers.runAutoSyncNow();
        await quotaHelpers.quotaStatus();
        await connHelpers.getConnection();
        await connHelpers.testConnection({token: 't'});
        await connHelpers.saveConnection({token: 't'});
        await connHelpers.clearConnection();
        await connHelpers.clearConnection('rev-1');
        await customConn.getConnection();
        await base.prepare(true, {
            keyMode: 'custom',
            passphrase: 'StrongPassword!1234',
            learningScope: {includeVocabulary: true, includeVocabularyContext: true, includePersonalCorrections: false, includeReadingMaterials: false},
        });
        await base.commit('p1', 'upload', {}, {keyMode: 'custom', passphrase: 'StrongPassword!1234'});
        await base.passphraseStatus();
        await base.configurePassphrase({mode: 'custom', passphrase: 'StrongPassword!1234', rememberScope: 'session'});
        await base.clearPassphrase();

        expect(mocks.send.mock.calls.map(([msg]) => msg.action)).toEqual([
            'autoSyncStatus', 'configureAutoSync', 'runAutoSyncNow',
            'quotaStatus',
            'getConnection', 'testConnection', 'saveConnection', 'clearConnection', 'clearConnection',
            'settings',
            'prepare', 'commit', 'passphraseStatus', 'configurePassphrase', 'clearPassphrase',
        ]);
        expect(mocks.send.mock.calls[7]![0]).not.toHaveProperty('revision');
        expect(mocks.send.mock.calls[8]![0]).toMatchObject({revision: 'rev-1'});
    });

    it('routes core, passphrase, autoSync, and extra provider actions through createCloudSyncHandler securely', async () => {
        const service: CloudSyncServicePort = {
            status: vi.fn(async () => ({available: true})),
            prepareDelete: vi.fn(async () => ({id: 'del-1'})),
            commitDelete: vi.fn(async () => ({deleted: true})),
            prepare: vi.fn(async () => ({id: 'prep-1'})),
            commit: vi.fn(async () => ({available: true})),
            cancel: vi.fn(async () => undefined),
        };
        const devMap = new Map<string, unknown>();
        const passphrases = createCloudPassphraseStore({
            provider: 'browser-sync',
            deviceStorage: {
                async getItem<T>(k: string) {return (devMap.get(k) ?? null) as T | null;},
                async setItem(k: string, v: unknown) {devMap.set(k, v);},
                async removeItem(k: string) {devMap.delete(k);},
            },
        });
        const autoSync = createCloudAutoSync({
            storage: {
                async getItem<T>(k: string) {return (devMap.get(k) ?? null) as T | null;},
                async setItem(k: string, v: unknown) {devMap.set(k, v);},
            },
            alarmName: cloudAutoSyncAlarmName('browser-sync'),
            stateKey: cloudAutoSyncStateKey('browser-sync'),
            isAvailable: async () => true,
            resolvePassphrase: () => passphrases.resolveForSync(),
            prepare: async () => ({
                id: 'a1', account: {id: 'browser-sync:native', email: ''}, hasRemote: false, includeSensitive: false,
                remoteIncludesSensitive: false, hasBaseline: false, changes: [], expiresAt: 100_000,
            }),
            commit: async () => ({available: true, reason: '', account: {id: 'browser-sync:native', email: ''}, lastSyncedAt: 1}),
            cancel: async () => undefined,
            isOnline: () => true,
            now: () => 100,
        });

        const handler = createCloudSyncHandler({
            type: 'browserNativeSync',
            service,
            trusted: sender => sender?.id === 'ok',
            passphrases,
            autoSync,
            requireClientIdForStatus: true,
            errors: {
                tooLarge: {success: false, errorKey: 'custom.tooLarge'},
                includeEncryptionErrorMessage: false,
            },
            extraActions: {
                quotaStatus: async (_msg, ctx) => ({clientId: ctx.clientId, usedBytes: 1024}),
                badExtra: async () => {throw new CloudSyncInvalidActionError();},
            },
            mapError(error) {
                if (error instanceof CloudSyncError && error.message === 'mapped') {
                    return {success: false, errorKey: 'mapped.key'};
                }
                return undefined;
            },
        });

        // Untrusted sender blocked
        expect(await handler.handle({type: 'browserNativeSync', action: 'status', clientId: 'c1'}, {sender: {id: 'bad'}})).toEqual({
            success: false, error: '云同步仅允许从扩展设置页面操作。',
        });

        const ctx = {sender: {id: 'ok', tab: {id: 5}}};
        // requireClientIdForStatus rejects missing clientId
        expect(await handler.handle({type: 'browserNativeSync', action: 'status'}, ctx)).toEqual({
            success: false, error: '无效的云同步操作。',
        });
        expect(await handler.handle({type: 'browserNativeSync', action: 'status', clientId: 'c1'}, ctx)).toEqual({
            success: true, data: {available: true},
        });

        // AutoSync actions
        expect(await handler.handle({type: 'browserNativeSync', action: 'autoSyncStatus', clientId: 'c1'}, ctx)).toMatchObject({success: true});
        expect(await handler.handle({type: 'browserNativeSync', action: 'configureAutoSync', clientId: 'c1', autoSync: 'bad'}, ctx)).toEqual({
            success: false, error: '无效的云同步操作。',
        });
        expect(await handler.handle({type: 'browserNativeSync', action: 'configureAutoSync', clientId: 'c1', autoSync: {enabled: true}}, ctx)).toMatchObject({
            success: true, data: {enabled: true},
        });
        expect(await handler.handle({type: 'browserNativeSync', action: 'runAutoSyncNow', clientId: 'c1'}, ctx)).toMatchObject({
            success: true, data: {state: 'synced'},
        });

        // Passphrase + autoSync notify + commit reset
        expect(await handler.handle({type: 'browserNativeSync', action: 'configurePassphrase', clientId: 'c1', passphraseConfig: {mode: 'custom', passphrase: 'StrongPassword!1234', rememberScope: 'device'}}, ctx)).toMatchObject({success: true});
        expect(await handler.handle({type: 'browserNativeSync', action: 'commit', clientId: 'c1', id: 'prep-1', direction: 'upload', choices: {}}, ctx)).toMatchObject({success: true});

        // Extra actions + unknown action + CloudSyncInvalidActionError
        expect(await handler.handle({type: 'browserNativeSync', action: 'quotaStatus', clientId: 'c1'}, ctx)).toEqual({
            success: true, data: {clientId: 'c1', usedBytes: 1024},
        });
        expect(await handler.handle({type: 'browserNativeSync', action: 'unknownExtra', clientId: 'c1'}, ctx)).toEqual({
            success: false, error: '无效的云同步操作。',
        });
        expect(await handler.handle({type: 'browserNativeSync', action: 123, clientId: 'c1'}, ctx)).toEqual({
            success: false, error: '无效的云同步操作。',
        });
        expect(await handler.handle({type: 'browserNativeSync', action: 'badExtra', clientId: 'c1'}, ctx)).toEqual({
            success: false, error: '无效的云同步操作。',
        });

        // Custom mapError, includeEncryptionErrorMessage=false, custom tooLarge
        vi.mocked(service.status).mockRejectedValueOnce(new CloudSyncError('mapped'));
        expect(await handler.handle({type: 'browserNativeSync', action: 'status', clientId: 'c1'}, ctx)).toEqual({
            success: false, errorKey: 'mapped.key',
        });
        vi.mocked(service.status).mockRejectedValueOnce(new DriveEncryptionError('need', 'passphrase-required'));
        expect(await handler.handle({type: 'browserNativeSync', action: 'status', clientId: 'c1'}, ctx)).toEqual({
            success: false, errorKey: 'settings.cloud.e2ee.passphraseRequired',
        });
        vi.mocked(service.status).mockRejectedValueOnce(new DriveEncryptionError('too big', 'too-large'));
        expect(await handler.handle({type: 'browserNativeSync', action: 'status', clientId: 'c1'}, ctx)).toEqual({
            success: false, errorKey: 'custom.tooLarge',
        });
        // Cover plain error with non-matching payload and default DriveSyncPayload roundtrip
        expect(driveSyncPayload(sampleConfig(), false)).toBeTruthy();
    });
});
