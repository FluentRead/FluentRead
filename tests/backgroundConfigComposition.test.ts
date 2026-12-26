import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createBackgroundMessageRouter, createBackgroundRuntimeMessageListener} from '@/src/services/messaging/backgroundRouter';
import type {ConfigPersistenceContext} from '@/src/app/background/handlers/configPersistence';

const ports = vi.hoisted(() => ({
    config: {uiLanguageSetupCompleted: true, marker: 'old'}, revision: 7,
    ready: Promise.resolve(), historyReady: Promise.resolve(), backupReady: Promise.resolve(),
    prepareSave: vi.fn(), preparePatch: vi.fn(), save: vi.fn(), count: vi.fn(), history: vi.fn(), backup: vi.fn(),
    getItem: vi.fn(), drive: vi.fn(), webdav: vi.fn(), onedrive: vi.fn(), dropbox: vi.fn(), browserSync: vi.fn(), githubGist: vi.fn(), cloud: vi.fn(), coordinators: [] as unknown[],
}));
vi.mock('@/src/services/config/store', () => ({
    config: ports.config, get configReady() {return ports.ready;}, get configHistoryReady() {return ports.historyReady;},
    getConfigRevision: () => ports.revision, prepareConfigSaveRequest: ports.prepareSave, prepareConfigPatchRequest: ports.preparePatch,
    saveConfig: ports.save, subscribeConfig: () => () => {}, incrementConfigCount: ports.count, applyConfigHistoryAction: ports.history,
}));
vi.mock('@/src/services/config/autoBackupStore', () => ({get configAutoBackupsReady() {return ports.backupReady;}, restoreConfigAutoBackup: ports.backup}));
vi.mock('@/src/platform/storage/configStorageRuntime', () => ({configStorage: {getItem: ports.getItem}}));
vi.mock('@/src/app/background/googleDriveSyncRuntime', () => ({createGoogleDriveSyncRuntime: (queue: any) => {
    ports.coordinators.push(queue);return {type: 'googleDriveEncryptedSync', handle: () => queue.run(ports.drive)};
}}));
vi.mock('@/src/app/background/webDavBackupRuntime', () => ({createWebDavBackupRuntime: (queue: any) => {
    ports.coordinators.push(queue);return {type: 'webDavConfigBackup', handle: () => queue.run(ports.webdav)};
}}));
vi.mock('@/src/app/background/oneDriveSyncRuntime', () => ({createOneDriveSyncRuntime: (queue: any) => {
    ports.coordinators.push(queue);return {type: 'oneDriveEncryptedSync', handle: () => queue.run(ports.onedrive)};
}}));
vi.mock('@/src/app/background/dropboxSyncRuntime', () => ({createDropboxSyncRuntime: (queue: any) => {
    ports.coordinators.push(queue);return {type: 'dropboxEncryptedSync', handle: () => queue.run(ports.dropbox)};
}}));
vi.mock('@/src/app/background/browserSyncRuntime', () => ({createBrowserSyncRuntime: (queue: any) => {
    ports.coordinators.push(queue);return {type: 'browserNativeConfigSync', handle: () => queue.run(ports.browserSync)};
}}));
vi.mock('@/src/app/background/githubGistSyncRuntime', () => ({createGitHubGistSyncRuntime: (queue: any) => {
    ports.coordinators.push(queue);return {type: 'githubGistConfigSync', handle: () => queue.run(ports.githubGist)};
}}));
vi.mock('@/src/app/background/fluentReadCloudRuntime', () => ({createFluentReadCloudRuntime: (queue: any) => {
    ports.coordinators.push(queue);return {type: 'fluentReadCloudSync', handle: () => queue.run(ports.cloud)};
}}));
import {createConfigBackgroundHandlers} from '@/src/app/background/configMessageHandlers';
import {TabTranslationStateStore} from '@/src/app/background/tabTranslationState';
import {Config} from '@/src/core/config/model';

const extension = {id: 'extension-id', url: 'chrome-extension://extension-id/options.html'};
const web = {id: 'extension-id', url: 'https://example.test/article', tab: {id: 4}, frameId: 0};
function deferred<T>() {let resolve!: (value: T) => void;let reject!: (reason: unknown) => void;const promise = new Promise<T>((yes, no) => {resolve = yes;reject = no;});return {promise, resolve, reject};}
function harness(register?: (sender: ConfigPersistenceContext['sender']) => Promise<void>) {
    const handlers = createConfigBackgroundHandlers(register);
    const listener = createBackgroundRuntimeMessageListener(createBackgroundMessageRouter(handlers), sender => ({sender} as ConfigPersistenceContext));
    return {handlers, send: (message: unknown, sender: unknown = extension) => listener(message, sender)};
}
beforeEach(() => {
    vi.stubGlobal('browser', {
        runtime: {
            id: 'extension-id',
            getURL: (path: string) => `chrome-extension://extension-id/${path.replace(/^\/+/u, '')}`,
        },
    });
    ports.ready = Promise.resolve();ports.historyReady = Promise.resolve();ports.backupReady = Promise.resolve();ports.revision = 7;
    ports.config.uiLanguageSetupCompleted = true;ports.config.marker = 'old';ports.coordinators.length = 0;
    for (const fn of [ports.prepareSave, ports.preparePatch, ports.save, ports.count, ports.history, ports.backup, ports.getItem, ports.drive, ports.webdav, ports.onedrive, ports.dropbox, ports.browserSync, ports.githubGist, ports.cloud]) fn.mockReset();
    ports.prepareSave.mockImplementation((incoming: object, _current: object, allow: boolean) => ({...incoming, allowed: allow}));
    ports.preparePatch.mockImplementation((incoming: object, _expected: object, current: object, allow: boolean) => ({...current, ...incoming, allowed: allow}));
    ports.save.mockResolvedValue(undefined);ports.count.mockResolvedValue(12);ports.history.mockResolvedValue({position: 3});ports.backup.mockResolvedValue({restored: 8});
    ports.drive.mockResolvedValue({success: true});ports.webdav.mockResolvedValue({success: true});
    ports.onedrive.mockResolvedValue({success: true});ports.dropbox.mockResolvedValue({success: true});
    ports.browserSync.mockResolvedValue({success: true});ports.githubGist.mockResolvedValue({success: true});
    ports.cloud.mockResolvedValue({success: true});
    ports.getItem.mockImplementation(async (key: string) => ({key, marker: 'safe', token: {secret: 'local-secret'}, nested: {apiKey: 'hidden', keep: true}}));
});
afterEach(() => {vi.restoreAllMocks();vi.unstubAllGlobals();vi.unstubAllEnvs();});

describe('background config message composition', () => {
    it('routes public configuration with sanitized credentials, registers receivers, and restricts private records and popup', async () => {
        const register = vi.fn(async () => undefined), h = harness(register);
        expect(ports.coordinators).toHaveLength(0);
        expect(await h.send({type: 'configStorageRead', key: 'local:config'}, web)).toEqual({success: true, value: {marker: 'safe', nested: {keep: true}}});
        expect(register).toHaveBeenCalledWith(web);
        expect(await h.send({type: 'configStorageRead', key: 'local:credentials'}, web)).toMatchObject({success: false, error: '当前上下文无权读取配置凭据'});
        expect(await h.send({type: 'configStorageRead', key: 'local:configHistory'}, web)).toMatchObject({success: false, error: '当前上下文无权读取该配置记录'});
        expect(await h.send({type: 'configStorageRead', key: 'local:credentials'}, extension)).toMatchObject({success: true, value: {token: {secret: 'local-secret'}}});
        expect(await h.send({type: 'popupStartup'}, extension)).toEqual({success: true, uiLanguageSetupCompleted: true});
        expect(await h.send({type: 'popupStartup'}, web)).toMatchObject({success: false, error: '当前上下文无权读取菜单启动提示'});
        expect(await h.send({type: 'configStorageRead', key: 'local:unknown'}, extension)).toMatchObject({success: false, error: '配置存储读取键无效'});
        expect(await h.send({type: 'not-registered'}, extension)).toEqual({success: false, error: '不支持的后台消息'});
    });
    it('waits for hydration before safe reads and startup while denying spoofed extension origins immediately', async () => {
        const ready = deferred<void>();ports.ready = ready.promise;const register = vi.fn(async () => undefined), h = harness(register);
        const read = h.send({type: 'configStorageRead', key: 'local:config'}, web);
        const popup = h.send({type: 'popupStartup'}, extension);
        const denied = await h.send({type: 'configStorageRead', key: 'local:credentials'}, {url: 'chrome-extension://extension-id.evil/options.html'});
        expect(denied).toMatchObject({success: false, error: '当前上下文无权读取配置凭据'});
        expect(ports.getItem).not.toHaveBeenCalled();expect(register).not.toHaveBeenCalled();
        ports.config.uiLanguageSetupCompleted = false;ready.resolve();
        expect(await read).toMatchObject({success: true, value: {marker: 'safe'}});
        expect(await popup).toEqual({success: true, uiLanguageSetupCompleted: false});
        expect(register).toHaveBeenCalledOnce();
        ports.getItem.mockRejectedValueOnce(new Error('storage unavailable'));
        expect(await h.send({type: 'configStorageRead', key: 'session:credentials'}, extension)).toMatchObject({success: false, error: 'storage unavailable'});
    });
    it('uses the right readiness barrier for history and auto-backup, propagates failures, and reads ordinary config independently', async () => {
        const history = deferred<void>(), backup = deferred<void>();ports.historyReady = history.promise;ports.backupReady = backup.promise;
        const h = harness();const pendingHistory = h.send({type: 'configStorageRead', key: 'local:configHistory'});const pendingBackup = h.send({type: 'configStorageRead', key: 'local:configAutoBackups'});
        expect(await h.send({type: 'configStorageRead', key: 'local:config'})).toMatchObject({success: true});
        expect(ports.getItem.mock.calls.map(call => call[0])).toEqual(['local:config']);
        history.resolve();expect(await pendingHistory).toMatchObject({success: true});expect(ports.getItem).toHaveBeenCalledWith('local:configHistory');
        backup.reject(new Error('backup unavailable'));expect(await pendingBackup).toMatchObject({success: false, error: 'backup unavailable'});
        expect(ports.getItem).not.toHaveBeenCalledWith('local:configAutoBackups');
    });
    it('uses sender privileges and shared persistence for single requests and ordered patch batches', async () => {
        const h = harness();
        expect(await h.send({type: 'persistConfig', config: {marker: 'web'}, clientId: 'web', sequence: 1}, web)).toEqual({success: true, revision: 7});
        expect(ports.prepareSave).toHaveBeenLastCalledWith({marker: 'web'}, ports.config, false);
        expect(await h.send({type: 'persistConfig', config: {marker: 'extension'}, clientId: 'extension', sequence: 1}, extension)).toEqual({success: true, revision: 7});
        expect(ports.prepareSave).toHaveBeenLastCalledWith({marker: 'extension'}, ports.config, true);
        const patches = [{sequence: 1, config: {marker: 'first'}, expected: {marker: 'old'}}, {sequence: 2, config: {marker: 'second'}, expected: {marker: 'first'}}];
        expect(await h.send({type: 'persistConfigBatch', clientId: 'batch', patches}, web)).toEqual({success: true, revision: 7});
        expect(ports.preparePatch).toHaveBeenNthCalledWith(1, patches[0].config, patches[0].expected, ports.config, false);
        expect(ports.preparePatch).toHaveBeenNthCalledWith(2, patches[1].config, patches[1].expected, ports.config, false);
        expect(ports.save).toHaveBeenCalledTimes(4);expect(ports.save.mock.calls.every(call => call[1].recordHistory === true)).toBe(true);
        expect(await h.send({type: 'persistConfigBatch', clientId: 'bad', patches: []}, extension)).toMatchObject({success: false});
        expect(await h.send({type: 'persistConfigBatch', clientId: 'invalid-tail', patches: [patches[0], {...patches[1], expected: {wrong: 'field'}}]}, extension)).toMatchObject({success: false});
        expect(ports.save).toHaveBeenCalledTimes(4); // Invalid later entries must reject before the first write.
    });
    it('shares mutation order across persistence, count, history, backup and remote commits when FluentRead Cloud is enabled, and recovers after failure', async () => {
        vi.stubEnv('VITE_FLUENTREAD_CLOUD_ENABLED', 'true');
        const gate = deferred<void>(), events: string[] = [];const h = harness();
        ports.save.mockImplementation(async () => {events.push('save:start');await gate.promise;events.push('save:end');});
        ports.count.mockImplementationOnce(async () => {events.push('count:failed');throw new Error('count failed');});
        ports.history.mockImplementation(async () => {events.push('history');return {position: 3};});
        ports.backup.mockImplementation(async () => {events.push('backup');return {restored: 8};});
        ports.drive.mockImplementation(async () => {events.push('drive');return {success: true};});
        ports.webdav.mockImplementation(async () => {events.push('webdav');return {success: true};});
        ports.onedrive.mockImplementation(async () => {events.push('onedrive');return {success: true};});
        ports.dropbox.mockImplementation(async () => {events.push('dropbox');return {success: true};});
        ports.browserSync.mockImplementation(async () => {events.push('browser-sync');return {success: true};});
        ports.githubGist.mockImplementation(async () => {events.push('github-gist');return {success: true};});
        ports.cloud.mockImplementation(async () => {events.push('cloud');return {success: true};});
        const save = h.send({type: 'persistConfig', config: {marker: 'write'}, clientId: 'a', sequence: 1});
        try {
            await vi.waitFor(() => expect(events).toEqual(['save:start']));
            const count = h.send({type: 'incrementConfigCount', delta: 1, operationId: 'operation-123'});
            const history = h.send({type: 'configHistoryAction', action: 'undo'});
            const backup = h.send({type: 'configAutoBackupRestore', version: 8});
            const drive = h.send({type: 'googleDriveEncryptedSync'}), webdav = h.send({type: 'webDavConfigBackup'});
            const onedrive = h.send({type: 'oneDriveEncryptedSync'}), dropbox = h.send({type: 'dropboxEncryptedSync'});
            const browserSync = h.send({type: 'browserNativeConfigSync'}), githubGist = h.send({type: 'githubGistConfigSync'});
            const cloud = h.send({type: 'fluentReadCloudSync'});
            await vi.waitFor(() => expect(ports.coordinators).toHaveLength(7));
            expect(ports.coordinators.every(coordinator => coordinator === ports.coordinators[0])).toBe(true);
            await Promise.resolve();expect(events).toEqual(['save:start']);gate.resolve();
            expect(await save).toEqual({success: true, revision: 7});expect(await count).toMatchObject({success: false, error: 'count failed'});
            expect(await history).toEqual({success: true, history: {position: 3}});expect(await backup).toEqual({success: true, result: {restored: 8}});
            expect(await drive).toEqual({success: true});expect(await webdav).toEqual({success: true});
            expect(await onedrive).toEqual({success: true});expect(await dropbox).toEqual({success: true});
            expect(await browserSync).toEqual({success: true});expect(await githubGist).toEqual({success: true});
            expect(await cloud).toEqual({success: true});
            expect(events.slice(0, 5)).toEqual(['save:start', 'save:end', 'count:failed', 'history', 'backup']);
            expect(new Set(events.slice(5))).toEqual(new Set(['drive', 'webdav', 'onedrive', 'dropbox', 'browser-sync', 'github-gist', 'cloud']));
            expect(events).toHaveLength(12);
        } finally {gate.resolve();}
    });
    it('warns on receiver registration failure yet returns sanitized config; missing receiver is supported', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const h = harness(vi.fn(async () => {throw new Error('closed tab');}));
        expect(await h.send({type: 'configStorageRead', key: 'local:config'}, web)).toMatchObject({success: true, value: {marker: 'safe'}});
        expect(warn).toHaveBeenCalledWith('[FluentRead] 网页配置通知登记失败');
        expect(await harness().send({type: 'configStorageRead', key: 'local:config'}, web)).toMatchObject({success: true});
    });
    it.each(['safari', 'firefox', 'edge'] as const)('uses a static unsupported Google Drive handler on %s builds without instantiating Drive runtime', async browserName => {
        vi.stubEnv('BROWSER', browserName);
        vi.stubGlobal('browser', {runtime: {id: 'extension-id', getURL: (path: string) => `safari-web-extension://extension-id/${path.replace(/^\/+/u, '')}`}});
        const optionsSender = {id: 'extension-id', url: 'safari-web-extension://extension-id/options.html'};
        try {
            const h = harness();
            expect(ports.coordinators).toHaveLength(0);
            expect(await h.send({type: 'googleDriveEncryptedSync', action: 'status'}, web)).toEqual({
                success: false, error: 'Google Drive 同步仅允许从扩展设置页面操作。',
            });
            expect(ports.coordinators).toHaveLength(0);
            expect(await h.send({type: 'googleDriveEncryptedSync', action: 'status'}, optionsSender)).toEqual({
                success: true,
                data: {available: false, reason: 'Google Drive 同步仅支持桌面版 Google Chrome；请改用 WebDAV 或本地备份。', account: null, lastSyncedAt: null},
            });
            expect(await h.send({type: 'googleDriveEncryptedSync', action: 'passphraseStatus'}, optionsSender)).toEqual({
                success: true,
                data: {mode: 'app', hasStoredPassphrase: false, storageScope: 'none'},
            });
            expect(await h.send({type: 'googleDriveEncryptedSync', action: 'prepare'}, optionsSender)).toEqual({
                success: false, error: 'Google Drive 同步仅支持桌面版 Google Chrome；请改用 WebDAV 或本地备份。',
            });
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it('shields FluentRead Cloud by default with static UNAVAILABLE/UNAUTHORIZED responses and clears lingering auto-sync alarms without instantiating runtime', async () => {
        const alarmListeners: Array<(alarm: {name?: string}) => void> = [];
        const clear = vi.fn()
            .mockRejectedValueOnce(new Error('alarms clear failed'))
            .mockResolvedValue(true);
        vi.stubGlobal('browser', {
            runtime: {
                id: 'extension-id',
                getURL: (path: string) => `chrome-extension://extension-id/${path.replace(/^\/+/u, '')}`,
            },
            alarms: {
                clear,
                onAlarm: {addListener: (fn: (alarm: {name?: string}) => void) => alarmListeners.push(fn)},
            },
        });
        const h = harness();
        expect(clear).toHaveBeenCalledTimes(1);
        expect(clear).toHaveBeenCalledWith('fluentread-cloud-sync-auto');
        expect(ports.coordinators).toHaveLength(0);

        expect(await h.send({type: 'fluentReadCloudSync', action: 'getStatus'}, web)).toEqual({
            success: false,
            code: 'UNAUTHORIZED',
            error: 'FluentRead 云同步仅允许从扩展设置页面操作。',
        });
        expect(await h.send({type: 'fluentReadCloudSync', action: 'getStatus'}, extension)).toEqual({
            success: false,
            code: 'UNAVAILABLE',
            error: 'FluentRead 云同步暂未开放。',
        });
        expect(ports.coordinators).toHaveLength(0);

        // Lingering auto-sync alarm clears again and never instantiates FluentRead Cloud runtime
        expect(alarmListeners).toHaveLength(1);
        alarmListeners[0]!({name: 'fluentread-cloud-sync-auto'});
        expect(clear).toHaveBeenCalledTimes(2);
        expect(ports.coordinators).toHaveLength(0);
    });

    it('wires FluentRead Cloud auto-sync alarm when VITE_FLUENTREAD_CLOUD_ENABLED=true without clearing it on startup', async () => {
        vi.stubEnv('VITE_FLUENTREAD_CLOUD_ENABLED', 'true');
        const alarmListeners: Array<(alarm: {name?: string}) => void> = [];
        const clear = vi.fn(async () => true);
        vi.stubGlobal('browser', {
            runtime: {
                id: 'extension-id',
                getURL: (path: string) => `chrome-extension://extension-id/${path.replace(/^\/+/u, '')}`,
            },
            alarms: {
                clear,
                onAlarm: {addListener: (fn: (alarm: {name?: string}) => void) => alarmListeners.push(fn)},
            },
        });
        const h = harness();
        expect(clear).not.toHaveBeenCalled();
        expect(ports.coordinators).toHaveLength(0);

        alarmListeners[0]!({name: 'fluentread-cloud-sync-auto'});
        await vi.waitFor(() => expect(ports.coordinators).toHaveLength(1));
        expect(await h.send({type: 'fluentReadCloudSync', action: 'getStatus'}, extension)).toEqual({success: true});
        expect(ports.cloud).toHaveBeenCalledOnce();
    });

    it('installs the favorite-service shortcut when tabTranslationStates is passed', () => {
        const addListener = vi.fn();
        vi.stubGlobal('browser', {
            runtime: {getURL: (path: string) => `chrome-extension://extension-id${path}`},
            commands: {onCommand: {addListener}},
        });
        createConfigBackgroundHandlers(undefined, new TabTranslationStateStore());
        expect(addListener).toHaveBeenCalledOnce();
    });

    it('serves popupBootstrap with empty manifest version fallback and warns when session mirror write fails', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const sessionSet = vi.fn(async () => {throw new Error('session quota');});
        vi.stubGlobal('browser', {
            runtime: {
                id: 'extension-id',
                getURL: (path: string) => `chrome-extension://extension-id/${path.replace(/^\/+/u, '')}`,
                getManifest: () => ({version: ''}),
            },
            storage: {session: {set: sessionSet}},
        });
        const snapshot = {...ports.config};
        const fullConfig = new Config();
        fullConfig.uiLanguageSetupCompleted = true;
        Object.assign(ports.config, fullConfig);
        try {
            const h = harness();
            const response = await h.send({type: 'popupBootstrap'}, extension) as {success: boolean; vm: {extVersion: string; configRev: number}};
            expect(response.success).toBe(true);
            expect(response.vm.extVersion).toBe('');
            expect(response.vm.configRev).toBe(7);
            expect(sessionSet).toHaveBeenCalled();
            expect(warn).toHaveBeenCalled();
        } finally {
            for (const key of Object.keys(ports.config)) {
                delete (ports.config as Record<string, unknown>)[key];
            }
            Object.assign(ports.config, snapshot);
        }
    });
});
