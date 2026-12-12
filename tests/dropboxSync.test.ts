import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => {
    const localStore = new Map<string, unknown>();
    const sessionStore = new Map<string, unknown>();
    const tabRemovedListeners: Array<(tabId: number) => void> = [];
    const tabUpdatedListeners: Array<(tabId: number, change: {status?: string}) => void> = [];
    return {
        localStore,
        sessionStore,
        tabRemovedListeners,
        tabUpdatedListeners,
        saveConfig: vi.fn(async () => undefined),
        prepareHydratedConfigForExport: vi.fn<() => Promise<Record<string, unknown>>>(async () => ({
            on: true,
            service: 'microsoft',
            uiLanguageSetupCompleted: true,
        })),
        prepareConfigForImport: vi.fn((value: Record<string, unknown>) => ({...value})),
        identity: {
            getRedirectURL: vi.fn(() => 'https://fixture.chromiumapp.org/dropbox'),
            launchWebAuthFlow: vi.fn(async ({url}: {url: string}) => {
                const state = new URL(url).searchParams.get('state')!;
                return `https://fixture.chromiumapp.org/dropbox?code=fixture-code&state=${state}`;
            }),
        },
        config: {
            on: true,
            service: 'microsoft',
            uiLanguageSetupCompleted: true,
        },
    };
});

vi.mock('webextension-polyfill', () => ({
    default: {
        runtime: {
            id: 'fixture-extension-id',
            getURL: (path: string) => `chrome-extension://fixture-extension-id/${path}`,
        },
        identity: mocks.identity,
        storage: {
            session: {
                get: vi.fn(async (key: string) => (mocks.sessionStore.has(key) ? {[key]: mocks.sessionStore.get(key)} : {})),
                set: vi.fn(async (items: Record<string, unknown>) => {
                    for (const [k, v] of Object.entries(items)) mocks.sessionStore.set(k, v);
                }),
                remove: vi.fn(async (key: string) => {
                    mocks.sessionStore.delete(key);
                }),
            },
        },
        tabs: {
            onRemoved: {
                addListener: vi.fn((listener: (tabId: number) => void) => {
                    mocks.tabRemovedListeners.push(listener);
                }),
            },
            onUpdated: {
                addListener: vi.fn((listener: (tabId: number, change: {status?: string}) => void) => {
                    mocks.tabUpdatedListeners.push(listener);
                }),
            },
        },
    },
}));

vi.mock('@/src/services/config/store', () => ({
    config: mocks.config,
    configReady: Promise.resolve(),
    prepareHydratedConfigForExport: mocks.prepareHydratedConfigForExport,
    saveConfig: mocks.saveConfig,
}));

vi.mock('@/src/core/config/transfer', async importOriginal => {
    const actual = await importOriginal<typeof import('@/src/core/config/transfer')>();
    return {
        ...actual,
        prepareConfigForImport: mocks.prepareConfigForImport,
    };
});

vi.mock('@/src/platform/storage/configStorageRuntime', () => ({
    configStorage: {
        getItem: vi.fn(async (key: string) => mocks.localStore.get(key) ?? null),
        setItem: vi.fn(async (key: string, value: unknown) => {
            mocks.localStore.set(key, value);
        }),
        removeItem: vi.fn(async (key: string) => {
            mocks.localStore.delete(key);
        }),
    },
}));

vi.mock('@/src/platform/storage/personalCorrectionRepository', () => ({
    PersonalCorrectionRepository: class {
        async list() {return [];}
        async replaceAll() {}
    },
}));

vi.mock('@/src/features/vocabulary/repository', () => ({
    vocabularyBook: {
        exportEntries: vi.fn(async () => []),
        importEntries: vi.fn(async () => undefined),
        list: vi.fn(async () => []),
    },
}));

vi.mock('@/src/features/vocabulary/materialRepository', () => ({
    MaterialRepository: class {
        async list() {return [];}
        async save() {}
        async remove() {}
    },
}));

import {createDropboxSync} from '@/src/services/config/dropboxSync';
import {createDropboxSyncRuntime} from '@/src/app/background/dropboxSyncRuntime';
import type {ConfigMutationCoordinator} from '@/src/app/background/handlers/configPersistence';
import {
    DROPBOX_DEFAULT_APP_KEY,
    DROPBOX_SCOPES,
    DROPBOX_SYNC_MESSAGE_TYPE,
    DROPBOX_SYNC_STATE_KEY,
    DROPBOX_TOKEN_ENDPOINT,
} from '@/src/platform/dropbox/constants';
import {encryptDriveConfig} from '@/src/platform/google-drive/encryption';
import {driveSyncPayload, toDriveSyncConfig} from '@/src/core/config/driveSync';
import {Config, normalizeConfig} from '@/src/core/config/model';

const makeConfig = (patch: Record<string, unknown> = {}) =>
    toDriveSyncConfig(normalizeConfig({...new Config(), videoServiceDefaultMigrated: true, ...patch}));

const validAppKey = 'fixtureDropboxAppKey123';
const trustedContext = {
    sender: {
        id: 'fixture-extension-id',
        url: 'chrome-extension://fixture-extension-id/options.html',
        tab: {id: 77},
    },
} as never;

beforeEach(() => {
    mocks.localStore.clear();
    mocks.sessionStore.clear();
    mocks.tabRemovedListeners.length = 0;
    mocks.tabUpdatedListeners.length = 0;
    mocks.saveConfig.mockClear();
    mocks.prepareConfigForImport.mockImplementation((value: Record<string, unknown>) => ({...value}));
    mocks.identity.launchWebAuthFlow.mockClear();
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('Dropbox sync service and background runtime', () => {
    it('wraps remoteConfigSync with Dropbox account-changed error message', async () => {
        let openCall = 0;
        let savedState: unknown = null;
        const service = createDropboxSync({
            auth: {
                availability: () => ({available: true, reason: ''}),
                open: async () => {
                    openCall += 1;
                    return {
                        account: {id: openCall === 1 ? 'dropbox:a' : 'dropbox:b', email: 'db@example.invalid'},
                        request: op => op('token'),
                    };
                },
                disconnect: async () => undefined,
            },
            api: {
                read: async () => null,
                write: async () => ({id: '1', version: 'rev1', modifiedTime: '2026-12-04T00:00:00Z', conditionalVersion: true}),
                remove: async () => undefined,
            },
            snapshot: async () => ({on: true}),
            apply: async () => undefined,
            readState: async () => savedState,
            writeState: async next => {savedState = next;},
            now: () => 1_000,
        });

        const preview = await service.prepare('custom-passphrase-1234', 1, 'client-1', false);
        await expect(service.commit(preview.id, 'custom-passphrase-1234', 'upload', {}, 1, 'client-1'))
            .rejects.toThrow('Dropbox 账号已切换');
    });

    it('defaults to the official public App key, supports build-time override, and reports unconfigured state when explicitly emptied', async () => {
        const runSpy = vi.fn(async <T>(task: () => Promise<T>) => task());
        const mutations: ConfigMutationCoordinator = {run: runSpy as ConfigMutationCoordinator['run']};

        // Defaults to official DROPBOX_DEFAULT_APP_KEY when __FLUENTREAD_DROPBOX_APP_KEY__ is absent
        const defaultRuntime = createDropboxSyncRuntime(mutations);
        expect(defaultRuntime.type).toBe(DROPBOX_SYNC_MESSAGE_TYPE);
        const statusDefault = await defaultRuntime.handle(
            {type: DROPBOX_SYNC_MESSAGE_TYPE, action: 'status'},
            trustedContext,
        );
        expect(statusDefault).toEqual({
            success: true,
            data: {
                available: true,
                reason: '',
                account: null,
                lastSyncedAt: null,
            },
        });

        // Falls back to DROPBOX_DEFAULT_APP_KEY when __FLUENTREAD_DROPBOX_APP_KEY__ is empty string (default WXT build)
        vi.stubGlobal('__FLUENTREAD_DROPBOX_APP_KEY__', '   ');
        const emptyEnvRuntime = createDropboxSyncRuntime(mutations);
        mocks.identity.launchWebAuthFlow.mockImplementationOnce(async ({url}: {url: string}) => {
            expect(new URL(url).searchParams.get('client_id')).toBe(DROPBOX_DEFAULT_APP_KEY);
            return undefined as never;
        });
        await emptyEnvRuntime.handle(
            {type: DROPBOX_SYNC_MESSAGE_TYPE, action: 'prepare', clientId: 'client-default', includeSensitive: false},
            trustedContext,
        );

        // Build-time override takes precedence when non-empty
        vi.stubGlobal('__FLUENTREAD_DROPBOX_APP_KEY__', ` ${validAppKey} `);
        const configured = createDropboxSyncRuntime(mutations);
        mocks.identity.launchWebAuthFlow.mockImplementationOnce(async ({url}: {url: string}) => {
            expect(new URL(url).searchParams.get('client_id')).toBe(validAppKey);
            return undefined as never;
        });
        await configured.handle(
            {type: DROPBOX_SYNC_MESSAGE_TYPE, action: 'prepare', clientId: 'client-override', includeSensitive: false},
            trustedContext,
        );

        // Explicit empty option override reports graceful unconfigured state
        const unconfigured = createDropboxSyncRuntime(mutations, {appKey: ''});
        const statusUnconfigured = await unconfigured.handle(
            {type: DROPBOX_SYNC_MESSAGE_TYPE, action: 'status'},
            trustedContext,
        );
        expect(statusUnconfigured).toEqual({
            success: true,
            data: {
                available: false,
                reason: 'settings.dropbox.error.notConfigured',
                account: null,
                lastSyncedAt: null,
            },
        });
    });

    it('enforces trusted settings sender, maps DropboxError keys, runs download/delete via mutations, and cancels on tab close/reload', async () => {
        const runSpy = vi.fn(async <T>(task: () => Promise<T>) => task());
        const mutations: ConfigMutationCoordinator = {run: runSpy as ConfigMutationCoordinator['run']};
        const handler = createDropboxSyncRuntime(mutations, {appKey: validAppKey});

        const untrusted = await handler.handle(
            {type: DROPBOX_SYNC_MESSAGE_TYPE, action: 'status'},
            {sender: {id: 'other-ext', url: 'https://evil.invalid'}} as never,
        );
        expect(untrusted).toMatchObject({success: false, error: expect.stringContaining('Dropbox')});

        mocks.prepareHydratedConfigForExport.mockImplementation(async () => makeConfig({theme: 'light'}));
        const remoteConfig = makeConfig({theme: 'dark'});
        const remoteContent = await encryptDriveConfig(
            driveSyncPayload(remoteConfig, false),
            'FluentReadEncryption',
            {keyMode: 'app'},
        );
        const meta = {
            id: 'id:db-1',
            rev: 'rev0001',
            server_modified: '2026-12-04T12:00:00Z',
            size: remoteContent.length,
        };
        let remoteExists = true;
        vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => {
            const href = String(url);
            if (href === DROPBOX_TOKEN_ENDPOINT) {
                return Response.json({
                    access_token: 'synthetic-db-token',
                    token_type: 'bearer',
                    expires_in: 14400,
                    scope: DROPBOX_SCOPES.join(' '),
                });
            }
            if (href.endsWith('/users/get_current_account')) {
                return Response.json({account_id: 'dbid:AAA111', email: 'db@example.invalid'});
            }
            if (href.endsWith('/files/download')) {
                if (!remoteExists) {
                    return new Response(
                        JSON.stringify({error: {'.tag': 'path', path: {'.tag': 'not_found'}}}),
                        {status: 409},
                    );
                }
                return new Response(remoteContent, {
                    status: 200,
                    headers: {'Dropbox-API-Result': JSON.stringify(meta)},
                });
            }
            if (href.endsWith('/files/delete_v2')) {
                remoteExists = false;
                return Response.json({metadata: meta});
            }
            return Response.json({}, {status: 500});
        }));

        const prepared = await handler.handle(
            {type: DROPBOX_SYNC_MESSAGE_TYPE, action: 'prepare', clientId: 'client-1', includeSensitive: false},
            trustedContext,
        ) as {success: true; data: {id: string; hasRemote: boolean}};
        expect(prepared.success).toBe(true);
        expect(prepared.data.hasRemote).toBe(true);

        const committed = await handler.handle(
            {type: DROPBOX_SYNC_MESSAGE_TYPE, action: 'commit', clientId: 'client-1', id: prepared.data.id, direction: 'download', choices: {}},
            trustedContext,
        );
        expect(committed).toMatchObject({success: true});
        expect(mutations.run).toHaveBeenCalledTimes(1);
        expect(mocks.saveConfig).toHaveBeenCalledTimes(1);

        // Apply import failure path
        mocks.prepareConfigForImport.mockReturnValueOnce(null as never);
        const preparedFail = await handler.handle(
            {type: DROPBOX_SYNC_MESSAGE_TYPE, action: 'prepare', clientId: 'client-1', includeSensitive: false},
            trustedContext,
        ) as {success: true; data: {id: string}};
        const commitFail = await handler.handle(
            {type: DROPBOX_SYNC_MESSAGE_TYPE, action: 'commit', clientId: 'client-1', id: preparedFail.data.id, direction: 'download', choices: {}},
            trustedContext,
        );
        expect(commitFail).toMatchObject({success: false});

        // Safe delete via files/delete_v2 with conditionalVersion: true
        const deletePreview = await handler.handle(
            {type: DROPBOX_SYNC_MESSAGE_TYPE, action: 'prepareDelete', clientId: 'client-1'},
            trustedContext,
        ) as {success: true; data: {id: string; canDelete: boolean}};
        expect(deletePreview.success).toBe(true);
        expect(deletePreview.data.canDelete).toBe(true);

        const deleted = await handler.handle(
            {type: DROPBOX_SYNC_MESSAGE_TYPE, action: 'commitDelete', clientId: 'client-1', id: deletePreview.data.id},
            trustedContext,
        );
        expect(deleted).toMatchObject({success: true, data: {deleted: true}});

        // DropboxError errorKey mapping on canceled auth
        mocks.identity.launchWebAuthFlow.mockResolvedValueOnce(undefined as never);
        const canceled = await handler.handle(
            {type: DROPBOX_SYNC_MESSAGE_TYPE, action: 'prepare', clientId: 'client-1', includeSensitive: false},
            trustedContext,
        );
        expect(canceled).toMatchObject({
            success: false,
            errorKey: 'settings.dropbox.error.canceled',
        });

        // Tab listeners cancel pending tab operations (including storage failure swallow)
        const pendingForTab = await handler.handle(
            {type: DROPBOX_SYNC_MESSAGE_TYPE, action: 'prepare', clientId: 'client-1', includeSensitive: false},
            trustedContext,
        );
        expect(pendingForTab).toMatchObject({success: true});
        const {configStorage} = await import('@/src/platform/storage/configStorageRuntime');
        const getItemCallsBefore = vi.mocked(configStorage.getItem).mock.calls.length;
        vi.mocked(configStorage.getItem)
            .mockRejectedValueOnce(new Error('storage offline'))
            .mockRejectedValueOnce(new Error('storage offline'));
        mocks.tabRemovedListeners.forEach(fn => fn(77));
        mocks.tabUpdatedListeners.forEach(fn => fn(77, {status: 'loading'}));
        mocks.tabUpdatedListeners.forEach(fn => fn(77, {status: 'complete'}));
        await vi.waitFor(() => expect(vi.mocked(configStorage.getItem).mock.calls.length).toBeGreaterThanOrEqual(getItemCallsBefore + 2));
    });

    it('defers service initialization, caches idle probes, recovers persisted MV3 previews, and handles pre-init probe races cleanly', async () => {
        const mutations: ConfigMutationCoordinator = {run: vi.fn(async <T>(task: () => Promise<T>) => task()) as ConfigMutationCoordinator['run']};
        const {configStorage} = await import('@/src/platform/storage/configStorageRuntime');

        // 1. Idle single-probe caching: first tab event probes once & caches null; subsequent events are O(1) no-ops
        vi.mocked(configStorage.getItem).mockClear();
        const idleHandler = createDropboxSyncRuntime(mutations, {appKey: validAppKey});
        expect(idleHandler.type).toBe(DROPBOX_SYNC_MESSAGE_TYPE);
        const idleRemoved = mocks.tabRemovedListeners[mocks.tabRemovedListeners.length - 1]!;
        const idleUpdated = mocks.tabUpdatedListeners[mocks.tabUpdatedListeners.length - 1]!;
        idleRemoved(99);
        await vi.waitFor(() => expect(configStorage.getItem).toHaveBeenCalledTimes(1));
        idleRemoved(100);
        idleUpdated(101, {status: 'loading'});
        await Promise.resolve();
        expect(configStorage.getItem).toHaveBeenCalledTimes(1);

        // 2. Storage error during pre-init probe is swallowed without poisoning cache; concurrent probes dedupe
        vi.mocked(configStorage.getItem).mockClear();
        const errHandler = createDropboxSyncRuntime(mutations, {appKey: validAppKey});
        expect(errHandler.type).toBe(DROPBOX_SYNC_MESSAGE_TYPE);
        const errRemoved = mocks.tabRemovedListeners[mocks.tabRemovedListeners.length - 1]!;
        let rejectFirst!: (err: Error) => void;
        vi.mocked(configStorage.getItem).mockReturnValueOnce(new Promise((_, reject) => {rejectFirst = reject;}));
        errRemoved(11);
        errRemoved(12);
        await vi.waitFor(() => expect(configStorage.getItem).toHaveBeenCalledTimes(1));
        rejectFirst(new Error('transient read error'));
        await Promise.resolve();
        await Promise.resolve();
        errRemoved(13);
        await vi.waitFor(() => expect(configStorage.getItem).toHaveBeenCalledTimes(2));

        // 3. MV3 restart recovery: unrelated tab probes & caches owner, second unrelated tab hits cached mismatch fast-path, owning tab clears state.prepared
        await configStorage.setItem(DROPBOX_SYNC_STATE_KEY, {
            version: 1,
            connected: true,
            accountId: 'dbid:1',
            baseline: '',
            lastSyncedAt: null,
            prepared: {id: 'db-preview', expiresAt: Date.now() + 60_000, content: 'cipher', tabId: 77, clientId: 'db-client-77', format: 2, scope: 'settings'},
        });
        vi.mocked(configStorage.getItem).mockClear();
        vi.mocked(configStorage.setItem).mockClear();
        const restarted = createDropboxSyncRuntime(mutations, {appKey: validAppKey});
        expect(restarted.type).toBe(DROPBOX_SYNC_MESSAGE_TYPE);
        const restartedRemoved = mocks.tabRemovedListeners[mocks.tabRemovedListeners.length - 1]!;
        const restartedUpdated = mocks.tabUpdatedListeners[mocks.tabUpdatedListeners.length - 1]!;
        restartedRemoved(88);
        await vi.waitFor(() => expect(configStorage.getItem).toHaveBeenCalledTimes(1));
        restartedRemoved(89);
        await Promise.resolve();
        expect(configStorage.getItem).toHaveBeenCalledTimes(1);
        expect(configStorage.setItem).not.toHaveBeenCalled();
        restartedUpdated(77, {status: 'loading'});
        await vi.waitFor(() => expect(configStorage.setItem).toHaveBeenCalled());
        expect((await configStorage.getItem(DROPBOX_SYNC_STATE_KEY) as {prepared?: unknown})?.prepared).toBeUndefined();

        // 4. Owning tab cancelTab rejection is swallowed
        await configStorage.setItem(DROPBOX_SYNC_STATE_KEY, {
            version: 1,
            connected: true,
            accountId: 'dbid:1',
            baseline: '',
            lastSyncedAt: null,
            prepared: {id: 'db-err', expiresAt: Date.now() + 60_000, content: 'cipher', tabId: 77, clientId: 'db-client-77', format: 2, scope: 'settings'},
        });
        vi.mocked(configStorage.getItem).mockClear();
        const swallow = createDropboxSyncRuntime(mutations, {appKey: validAppKey});
        expect(swallow.type).toBe(DROPBOX_SYNC_MESSAGE_TYPE);
        const swallowRemoved = mocks.tabRemovedListeners[mocks.tabRemovedListeners.length - 1]!;
        swallowRemoved(88);
        await vi.waitFor(() => expect(configStorage.getItem).toHaveBeenCalledTimes(1));
        vi.mocked(configStorage.getItem).mockRejectedValueOnce(new Error('cancelTab read failure'));
        swallowRemoved(77);
        await vi.waitFor(() => expect(configStorage.getItem).toHaveBeenCalledTimes(2));

        // 5. Mid-probe init race with null probe -> does not cancel newly started prepare
        vi.mocked(configStorage.getItem).mockClear();
        const raceNull = createDropboxSyncRuntime(mutations, {appKey: validAppKey});
        const raceNullUpdated = mocks.tabUpdatedListeners[mocks.tabUpdatedListeners.length - 1]!;
        let resolveNullProbe!: (v: unknown) => void;
        vi.mocked(configStorage.getItem).mockReturnValueOnce(new Promise(r => {resolveNullProbe = r;}));
        raceNullUpdated(77, {status: 'loading'});
        await vi.waitFor(() => expect(configStorage.getItem).toHaveBeenCalledTimes(1));
        await raceNull.handle({type: DROPBOX_SYNC_MESSAGE_TYPE, action: 'status'}, trustedContext);
        resolveNullProbe(null);
        await Promise.resolve();

        // 6. Mid-probe init race WITH owner.clientId -> clears stale persisted preview
        const staleWithClient = {
            version: 1,
            connected: true,
            accountId: 'dbid:1',
            baseline: '',
            lastSyncedAt: null,
            prepared: {id: 'db-stale-1', expiresAt: Date.now() + 60_000, content: 'c', tabId: 77, clientId: 'old-client', format: 2, scope: 'settings'},
        };
        await configStorage.setItem(DROPBOX_SYNC_STATE_KEY, staleWithClient);
        vi.mocked(configStorage.getItem).mockClear();
        vi.mocked(configStorage.setItem).mockClear();
        const raceWithClient = createDropboxSyncRuntime(mutations, {appKey: validAppKey});
        const raceUpdated1 = mocks.tabUpdatedListeners[mocks.tabUpdatedListeners.length - 1]!;
        let resolveStale1!: (v: unknown) => void;
        vi.mocked(configStorage.getItem).mockReturnValueOnce(new Promise(r => {resolveStale1 = r;}));
        raceUpdated1(77, {status: 'loading'});
        await vi.waitFor(() => expect(configStorage.getItem).toHaveBeenCalledTimes(1));
        await raceWithClient.handle({type: DROPBOX_SYNC_MESSAGE_TYPE, action: 'status'}, trustedContext);
        resolveStale1(staleWithClient);
        await vi.waitFor(() => expect(configStorage.setItem).toHaveBeenCalled());
        expect((await configStorage.getItem(DROPBOX_SYNC_STATE_KEY) as {prepared?: unknown})?.prepared).toBeUndefined();

        // 7. Mid-probe init race WITHOUT owner.clientId -> safely returns undefined without touching persisted state
        const staleNoClient = {
            version: 1,
            connected: true,
            accountId: 'dbid:1',
            baseline: '',
            lastSyncedAt: null,
            prepared: {id: 'db-stale-2', expiresAt: Date.now() + 60_000, content: 'c', tabId: 77, format: 2, scope: 'settings'},
        };
        await configStorage.setItem(DROPBOX_SYNC_STATE_KEY, staleNoClient);
        vi.mocked(configStorage.getItem).mockClear();
        vi.mocked(configStorage.setItem).mockClear();
        const raceNoClient = createDropboxSyncRuntime(mutations, {appKey: validAppKey});
        const raceUpdated2 = mocks.tabUpdatedListeners[mocks.tabUpdatedListeners.length - 1]!;
        let resolveStale2!: (v: unknown) => void;
        vi.mocked(configStorage.getItem).mockReturnValueOnce(new Promise(r => {resolveStale2 = r;}));
        raceUpdated2(77, {status: 'loading'});
        await vi.waitFor(() => expect(configStorage.getItem).toHaveBeenCalledTimes(1));
        await raceNoClient.handle({type: DROPBOX_SYNC_MESSAGE_TYPE, action: 'status'}, trustedContext);
        resolveStale2(staleNoClient);
        await Promise.resolve();
        await Promise.resolve();
        expect(configStorage.setItem).not.toHaveBeenCalled();
    });
});
