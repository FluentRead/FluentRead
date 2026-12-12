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
            getRedirectURL: vi.fn(() => 'https://fixture.chromiumapp.org/onedrive'),
            launchWebAuthFlow: vi.fn(async ({url}: {url: string}) => {
                const state = new URL(url).searchParams.get('state')!;
                return `https://fixture.chromiumapp.org/onedrive?code=fixture-code&state=${state}`;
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

import {createOneDriveSync} from '@/src/services/config/oneDriveSync';
import {createOneDriveSyncRuntime} from '@/src/app/background/oneDriveSyncRuntime';
import type {ConfigMutationCoordinator} from '@/src/app/background/handlers/configPersistence';
import {
    ONEDRIVE_MESSAGE_TYPE,
    ONEDRIVE_SCOPES,
    ONEDRIVE_STATE_KEY,
    ONEDRIVE_TOKEN_ENDPOINT,
} from '@/src/platform/onedrive/constants';
import {encryptDriveConfig} from '@/src/platform/google-drive/encryption';
import {driveSyncPayload, toDriveSyncConfig} from '@/src/core/config/driveSync';
import {Config, normalizeConfig} from '@/src/core/config/model';

const makeConfig = (patch: Record<string, unknown> = {}) =>
    toDriveSyncConfig(normalizeConfig({...new Config(), videoServiceDefaultMigrated: true, ...patch}));

const validClientId = '11111111-1111-4111-8111-111111111111';
const trustedContext = {
    sender: {
        id: 'fixture-extension-id',
        url: 'chrome-extension://fixture-extension-id/options.html',
        tab: {id: 42},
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

describe('OneDrive sync service and background runtime', () => {
    it('wraps remoteConfigSync with Microsoft account-changed error message', async () => {
        let openCall = 0;
        let savedState: unknown = null;
        const service = createOneDriveSync({
            auth: {
                availability: () => ({available: true, reason: ''}),
                open: async () => {
                    openCall += 1;
                    return {
                        account: {id: openCall === 1 ? 'onedrive:a' : 'onedrive:b', email: 'a@example.invalid'},
                        request: op => op('token'),
                    };
                },
                disconnect: async () => undefined,
            },
            api: {
                read: async () => null,
                write: async () => ({id: '1', etag: '"v1"', version: '"v1"', modifiedTime: '2026-12-04T00:00:00Z'}),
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
            .rejects.toThrow('Microsoft 账号已切换');
    });

    it('reports unconfigured state gracefully and reads build-time __FLUENTREAD_ONEDRIVE_CLIENT_ID__', async () => {
        const runSpy = vi.fn(async <T>(task: () => Promise<T>) => task());
        const mutations: ConfigMutationCoordinator = {run: runSpy as ConfigMutationCoordinator['run']};

        // Unconfigured when global define is absent
        const unconfigured = createOneDriveSyncRuntime(mutations);
        expect(unconfigured.type).toBe(ONEDRIVE_MESSAGE_TYPE);
        const statusUnconfigured = await unconfigured.handle(
            {type: ONEDRIVE_MESSAGE_TYPE, action: 'status'},
            trustedContext,
        );
        expect(statusUnconfigured).toEqual({
            success: true,
            data: {
                available: false,
                reason: 'settings.onedrive.error.notConfigured',
                account: null,
                lastSyncedAt: null,
            },
        });

        // Configured via Vite define global
        vi.stubGlobal('__FLUENTREAD_ONEDRIVE_CLIENT_ID__', ` ${validClientId} `);
        const configured = createOneDriveSyncRuntime(mutations);
        const statusConfigured = await configured.handle(
            {type: ONEDRIVE_MESSAGE_TYPE, action: 'status'},
            trustedContext,
        );
        expect(statusConfigured).toMatchObject({
            success: true,
            data: {available: true, reason: ''},
        });
    });

    it('enforces trusted settings sender, maps OneDriveError keys, runs upload/download/delete via mutations, and cancels on tab close/reload', async () => {
        const runSpy = vi.fn(async <T>(task: () => Promise<T>) => task());
        const mutations: ConfigMutationCoordinator = {run: runSpy as ConfigMutationCoordinator['run']};
        const handler = createOneDriveSyncRuntime(mutations, {clientId: validClientId});

        // Untrusted sender rejected
        const untrusted = await handler.handle(
            {type: ONEDRIVE_MESSAGE_TYPE, action: 'status'},
            {sender: {id: 'other-ext', url: 'https://evil.invalid'}} as never,
        );
        expect(untrusted).toMatchObject({success: false, error: expect.stringContaining('OneDrive')});

        // Mock Graph API for prepare -> commit(download) -> apply -> prepareDelete -> commitDelete
        mocks.prepareHydratedConfigForExport.mockImplementation(async () => makeConfig({theme: 'light'}));
        const remoteConfig = makeConfig({theme: 'dark'});
        const remoteContent = await encryptDriveConfig(
            driveSyncPayload(remoteConfig, false),
            'FluentReadEncryption',
            {keyMode: 'app'},
        );
        let remoteExists = true;
        vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
            const href = String(url);
            if (href === ONEDRIVE_TOKEN_ENDPOINT) {
                return Response.json({
                    access_token: 'synthetic-token',
                    token_type: 'Bearer',
                    expires_in: 3600,
                    scope: ONEDRIVE_SCOPES.join(' '),
                });
            }
            if (href.includes('/me?$select=')) {
                return Response.json({id: 'user-1', mail: 'ms@example.invalid'});
            }
            if (href.includes('/me/drive/special/approot')) {
                return Response.json({id: 'approot-1'});
            }
            if (href.includes('download.1drv.com')) {
                return new Response(remoteContent);
            }
            if (init?.method === 'DELETE' && href.includes('/me/drive/items/item-1')) {
                remoteExists = false;
                return new Response(null, {status: 204});
            }
            if (href.includes('/me/drive/items/')) {
                if (!remoteExists) return Response.json({}, {status: 404});
                return Response.json({
                    id: 'item-1',
                    eTag: '"etag-v1"',
                    lastModifiedDateTime: '2026-12-04T12:00:00Z',
                    '@microsoft.graph.downloadUrl': 'https://download.1drv.com/blob',
                });
            }
            return Response.json({}, {status: 500});
        }));

        // Prepare & download commit exercises apply() and mutations.run()
        const prepared = await handler.handle(
            {type: ONEDRIVE_MESSAGE_TYPE, action: 'prepare', clientId: 'client-1', includeSensitive: false},
            trustedContext,
        ) as {success: true; data: {id: string; hasRemote: boolean}};
        expect(prepared.success).toBe(true);
        expect(prepared.data.hasRemote).toBe(true);

        const committed = await handler.handle(
            {type: ONEDRIVE_MESSAGE_TYPE, action: 'commit', clientId: 'client-1', id: prepared.data.id, direction: 'download', choices: {}},
            trustedContext,
        );
        expect(committed).toMatchObject({success: true});
        expect(mutations.run).toHaveBeenCalledTimes(1);
        expect(mocks.saveConfig).toHaveBeenCalledTimes(1);

        // Apply import failure path
        mocks.prepareConfigForImport.mockReturnValueOnce(null as never);
        const preparedFail = await handler.handle(
            {type: ONEDRIVE_MESSAGE_TYPE, action: 'prepare', clientId: 'client-1', includeSensitive: false},
            trustedContext,
        ) as {success: true; data: {id: string}};
        const commitFail = await handler.handle(
            {type: ONEDRIVE_MESSAGE_TYPE, action: 'commit', clientId: 'client-1', id: preparedFail.data.id, direction: 'download', choices: {}},
            trustedContext,
        );
        expect(commitFail).toMatchObject({success: false});

        // Safe delete flow
        const deletePreview = await handler.handle(
            {type: ONEDRIVE_MESSAGE_TYPE, action: 'prepareDelete', clientId: 'client-1'},
            trustedContext,
        ) as {success: true; data: {id: string; canDelete: boolean}};
        expect(deletePreview.success).toBe(true);
        expect(deletePreview.data.canDelete).toBe(true);

        const deleted = await handler.handle(
            {type: ONEDRIVE_MESSAGE_TYPE, action: 'commitDelete', clientId: 'client-1', id: deletePreview.data.id},
            trustedContext,
        );
        expect(deleted).toMatchObject({success: true, data: {deleted: true}});

        // OneDriveError errorKey mapping on auth failure
        mocks.identity.launchWebAuthFlow.mockResolvedValueOnce(undefined as never);
        const canceled = await handler.handle(
            {type: ONEDRIVE_MESSAGE_TYPE, action: 'prepare', clientId: 'client-1', includeSensitive: false},
            trustedContext,
        );
        expect(canceled).toMatchObject({
            success: false,
            errorKey: 'settings.onedrive.error.authCanceled',
        });

        // Tab listeners cancel pending tab operations on remove and loading update (including storage failure swallow)
        const pendingForTab = await handler.handle(
            {type: ONEDRIVE_MESSAGE_TYPE, action: 'prepare', clientId: 'client-1', includeSensitive: false},
            trustedContext,
        );
        expect(pendingForTab).toMatchObject({success: true});
        const {configStorage} = await import('@/src/platform/storage/configStorageRuntime');
        const getItemCallsBefore = vi.mocked(configStorage.getItem).mock.calls.length;
        vi.mocked(configStorage.getItem)
            .mockRejectedValueOnce(new Error('storage offline'))
            .mockRejectedValueOnce(new Error('storage offline'));
        mocks.tabRemovedListeners.forEach(fn => fn(42));
        mocks.tabUpdatedListeners.forEach(fn => fn(42, {status: 'loading'}));
        mocks.tabUpdatedListeners.forEach(fn => fn(42, {status: 'complete'}));
        await vi.waitFor(() => expect(vi.mocked(configStorage.getItem).mock.calls.length).toBeGreaterThanOrEqual(getItemCallsBefore + 2));
    });

    it('defers service initialization while caching idle tab probes and still cleans up persisted MV3 previews after restart', async () => {
        const mutations: ConfigMutationCoordinator = {run: vi.fn(async <T>(task: () => Promise<T>) => task()) as ConfigMutationCoordinator['run']};
        const {configStorage} = await import('@/src/platform/storage/configStorageRuntime');
        vi.mocked(configStorage.getItem).mockClear();
        vi.mocked(configStorage.setItem).mockClear();

        // Case 1: No persisted preview — first tab event probes once and caches null; subsequent tab events are O(1) no-ops
        const idleHandler = createOneDriveSyncRuntime(mutations, {clientId: validClientId});
        expect(idleHandler.type).toBe(ONEDRIVE_MESSAGE_TYPE);
        expect(mocks.tabRemovedListeners).toHaveLength(1);
        expect(mocks.tabUpdatedListeners).toHaveLength(1);
        expect(configStorage.getItem).not.toHaveBeenCalled();

        mocks.tabRemovedListeners[0]!(99);
        await vi.waitFor(() => expect(configStorage.getItem).toHaveBeenCalledTimes(1));
        mocks.tabRemovedListeners[0]!(100);
        mocks.tabUpdatedListeners[0]!(101, {status: 'loading'});
        await Promise.resolve();
        expect(configStorage.getItem).toHaveBeenCalledTimes(1);

        // First message lazily initializes the runtime and returns status normally
        const status = await idleHandler.handle({type: ONEDRIVE_MESSAGE_TYPE, action: 'status'}, trustedContext);
        expect(status).toMatchObject({success: true, data: {available: true}});

        // Case 2: MV3 SW restart recovery — persisted state.prepared.tabId exists before any message arrives
        vi.mocked(configStorage.getItem).mockClear();
        vi.mocked(configStorage.setItem).mockClear();
        const persistedState = {
            version: 1,
            connected: true,
            accountId: 'user-1',
            baseline: '',
            lastSyncedAt: null,
            prepared: {
                id: 'persisted-preview',
                expiresAt: Date.now() + 60_000,
                content: 'cipher',
                tabId: 77,
                clientId: 'client-77',
                format: 2,
                scope: 'settings',
            },
        };
        await configStorage.setItem(ONEDRIVE_STATE_KEY, persistedState);
        vi.mocked(configStorage.getItem).mockClear();
        vi.mocked(configStorage.setItem).mockClear();

        const restartedHandler = createOneDriveSyncRuntime(mutations, {clientId: validClientId});
        expect(restartedHandler.type).toBe(ONEDRIVE_MESSAGE_TYPE);
        const restartedRemoved = mocks.tabRemovedListeners[mocks.tabRemovedListeners.length - 1]!;
        const restartedUpdated = mocks.tabUpdatedListeners[mocks.tabUpdatedListeners.length - 1]!;

        // Unrelated tab close probes persisted owner (77) without cancelling or modifying state
        restartedRemoved(88);
        await vi.waitFor(() => expect(configStorage.getItem).toHaveBeenCalledTimes(1));
        expect(configStorage.setItem).not.toHaveBeenCalled();

        // Reloading the owning tab (77) before any message arrives lazily initializes and clears state.prepared
        restartedUpdated(77, {status: 'loading'});
        await vi.waitFor(() => expect(configStorage.setItem).toHaveBeenCalled());
        const saved = await configStorage.getItem(ONEDRIVE_STATE_KEY) as {prepared?: unknown} | null;
        expect(saved?.prepared).toBeUndefined();
    });

    it('does not cancel a newly started prepare when an earlier pre-init loading probe resolves with null', async () => {
        const mutations: ConfigMutationCoordinator = {run: vi.fn(async <T>(task: () => Promise<T>) => task()) as ConfigMutationCoordinator['run']};
        const {configStorage} = await import('@/src/platform/storage/configStorageRuntime');
        vi.mocked(configStorage.getItem).mockClear();
        const handler = createOneDriveSyncRuntime(mutations, {clientId: validClientId});
        const onUpdated = mocks.tabUpdatedListeners[mocks.tabUpdatedListeners.length - 1]!;

        // Hold the initial pre-init probe in flight until after a prepare message initializes the runtime
        let resolveProbe!: (value: unknown) => void;
        const probeDeferred = new Promise<unknown>((resolve) => {resolveProbe = resolve;});
        vi.mocked(configStorage.getItem).mockReturnValueOnce(probeDeferred);

        // Hold OAuth open until the stale probe has resolved so any erroneous cancelTab(77) would abort it
        let resolveAuth!: (value: string) => void;
        const authDeferred = new Promise<string>((resolve) => {resolveAuth = resolve;});
        let capturedAuthUrl = '';
        mocks.identity.launchWebAuthFlow.mockImplementationOnce(async ({url}: {url: string}) => {
            capturedAuthUrl = url;
            return authDeferred;
        });

        mocks.prepareHydratedConfigForExport.mockImplementation(async () => makeConfig({theme: 'light'}));
        vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => {
            const href = String(url);
            if (href === ONEDRIVE_TOKEN_ENDPOINT) {
                return Response.json({
                    access_token: 'synthetic-token',
                    token_type: 'Bearer',
                    expires_in: 3600,
                    scope: ONEDRIVE_SCOPES.join(' '),
                });
            }
            if (href.includes('/me?$select=')) {
                return Response.json({id: 'user-1', mail: 'ms@example.invalid'});
            }
            if (href.includes('/me/drive/special/approot')) {
                return Response.json({id: 'approot-1'});
            }
            if (href.includes('/me/drive/items/')) {
                return Response.json({}, {status: 404});
            }
            return Response.json({}, {status: 500});
        }));

        // 1. Tab 77 fires loading -> starts pre-init storage probe
        onUpdated(77, {status: 'loading'});
        await vi.waitFor(() => expect(configStorage.getItem).toHaveBeenCalledTimes(1));

        // 2. Before probe resolves, tab 77 sends prepare -> lazily initializes runtime and starts auth
        const preparePromise = handler.handle(
            {type: ONEDRIVE_MESSAGE_TYPE, action: 'prepare', clientId: 'race-client', includeSensitive: false},
            {sender: {id: 'fixture-extension-id', url: 'chrome-extension://fixture-extension-id/options.html', tab: {id: 77}}} as never,
        );
        await vi.waitFor(() => expect(capturedAuthUrl).not.toBe(''));

        // 3. Stale pre-init probe now resolves with null (no persisted preview existed)
        resolveProbe(null);
        await Promise.resolve();
        await Promise.resolve();

        // 4. Complete OAuth -> prepare MUST NOT have been aborted by the stale probe
        const authState = new URL(capturedAuthUrl).searchParams.get('state')!;
        resolveAuth(`https://fixture.chromiumapp.org/onedrive?code=race-code&state=${authState}`);
        const prepared = await preparePromise as {success: boolean; data?: {id?: string}};
        expect(prepared.success).toBe(true);
        expect(typeof prepared.data?.id).toBe('string');
    });

    it('covers pre-init probe failure retry, cached mismatch fast-path, cancelTab error swallow, and mid-probe init races with/without clientId', async () => {
        const mutations: ConfigMutationCoordinator = {run: vi.fn(async <T>(task: () => Promise<T>) => task()) as ConfigMutationCoordinator['run']};
        const {configStorage} = await import('@/src/platform/storage/configStorageRuntime');

        // 1. Storage error during pre-init probe is swallowed without poisoning cache; concurrent probes dedupe; next probe retries
        vi.mocked(configStorage.getItem).mockClear();
        vi.mocked(configStorage.setItem).mockClear();
        const errHandler = createOneDriveSyncRuntime(mutations, {clientId: validClientId});
        expect(errHandler.type).toBe(ONEDRIVE_MESSAGE_TYPE);
        const errRemoved = mocks.tabRemovedListeners[mocks.tabRemovedListeners.length - 1]!;
        let rejectFirst!: (err: Error) => void;
        vi.mocked(configStorage.getItem).mockReturnValueOnce(new Promise((_, reject) => {rejectFirst = reject;}));
        errRemoved(11);
        errRemoved(12); // deduped onto in-flight persistedProbe
        await vi.waitFor(() => expect(configStorage.getItem).toHaveBeenCalledTimes(1));
        rejectFirst(new Error('transient read error'));
        await Promise.resolve();
        await Promise.resolve();
        // Cache was NOT poisoned: next event retries getItem and caches null
        errRemoved(13);
        await vi.waitFor(() => expect(configStorage.getItem).toHaveBeenCalledTimes(2));

        // 2. Cached owner mismatch fast-path + owning tab cancelTab rejection swallowed
        await configStorage.setItem(ONEDRIVE_STATE_KEY, {
            version: 1,
            connected: true,
            accountId: 'user-1',
            baseline: '',
            lastSyncedAt: null,
            prepared: {id: 'p-err', expiresAt: Date.now() + 60_000, content: 'c', tabId: 77, clientId: 'c-77', format: 2, scope: 'settings'},
        });
        vi.mocked(configStorage.getItem).mockClear();
        const swallowHandler = createOneDriveSyncRuntime(mutations, {clientId: validClientId});
        expect(swallowHandler.type).toBe(ONEDRIVE_MESSAGE_TYPE);
        const swallowRemoved = mocks.tabRemovedListeners[mocks.tabRemovedListeners.length - 1]!;
        swallowRemoved(88); // probes & caches {tabId: 77}
        await vi.waitFor(() => expect(configStorage.getItem).toHaveBeenCalledTimes(1));
        swallowRemoved(89); // cached mismatch fast-path -> no extra getItem
        await Promise.resolve();
        expect(configStorage.getItem).toHaveBeenCalledTimes(1);
        // Now owning tab 77 hits cached persistedPreview !== undefined, calls cancelTab(77) whose read rejects and is swallowed
        vi.mocked(configStorage.getItem).mockRejectedValueOnce(new Error('cancelTab read failure'));
        swallowRemoved(77);
        await vi.waitFor(() => expect(configStorage.getItem).toHaveBeenCalledTimes(2));

        // 3. Mid-probe init race WITH owner.clientId -> clears exact stale persisted preview via cancel(id, tabId, clientId)
        const staleWithClient = {
            version: 1,
            connected: true,
            accountId: 'user-1',
            baseline: '',
            lastSyncedAt: null,
            prepared: {id: 'stale-1', expiresAt: Date.now() + 60_000, content: 'c', tabId: 77, clientId: 'old-client', format: 2, scope: 'settings'},
        };
        await configStorage.setItem(ONEDRIVE_STATE_KEY, staleWithClient);
        vi.mocked(configStorage.getItem).mockClear();
        vi.mocked(configStorage.setItem).mockClear();
        const raceWithClient = createOneDriveSyncRuntime(mutations, {clientId: validClientId});
        const raceUpdated1 = mocks.tabUpdatedListeners[mocks.tabUpdatedListeners.length - 1]!;
        let resolveStale1!: (v: unknown) => void;
        vi.mocked(configStorage.getItem).mockReturnValueOnce(new Promise(r => {resolveStale1 = r;}));
        raceUpdated1(77, {status: 'loading'});
        await vi.waitFor(() => expect(configStorage.getItem).toHaveBeenCalledTimes(1));
        await raceWithClient.handle({type: ONEDRIVE_MESSAGE_TYPE, action: 'status'}, trustedContext);
        resolveStale1(staleWithClient);
        await vi.waitFor(() => expect(configStorage.setItem).toHaveBeenCalled());
        expect((await configStorage.getItem(ONEDRIVE_STATE_KEY) as {prepared?: unknown})?.prepared).toBeUndefined();

        // 4. Mid-probe init race WITHOUT owner.clientId -> safely returns undefined without touching persisted state
        const staleNoClient = {
            version: 1,
            connected: true,
            accountId: 'user-1',
            baseline: '',
            lastSyncedAt: null,
            prepared: {id: 'stale-2', expiresAt: Date.now() + 60_000, content: 'c', tabId: 77, format: 2, scope: 'settings'},
        };
        await configStorage.setItem(ONEDRIVE_STATE_KEY, staleNoClient);
        vi.mocked(configStorage.getItem).mockClear();
        vi.mocked(configStorage.setItem).mockClear();
        const raceNoClient = createOneDriveSyncRuntime(mutations, {clientId: validClientId});
        const raceUpdated2 = mocks.tabUpdatedListeners[mocks.tabUpdatedListeners.length - 1]!;
        let resolveStale2!: (v: unknown) => void;
        vi.mocked(configStorage.getItem).mockReturnValueOnce(new Promise(r => {resolveStale2 = r;}));
        raceUpdated2(77, {status: 'loading'});
        await vi.waitFor(() => expect(configStorage.getItem).toHaveBeenCalledTimes(1));
        await raceNoClient.handle({type: ONEDRIVE_MESSAGE_TYPE, action: 'status'}, trustedContext);
        resolveStale2(staleNoClient);
        await Promise.resolve();
        await Promise.resolve();
        expect(configStorage.setItem).not.toHaveBeenCalled();
    });
});
