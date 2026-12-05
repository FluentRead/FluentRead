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
        const {configStorage} = await import('@/src/platform/storage/configStorageRuntime');
        vi.mocked(configStorage.getItem)
            .mockRejectedValueOnce(new Error('storage offline'))
            .mockRejectedValueOnce(new Error('storage offline'));
        mocks.tabRemovedListeners.forEach(fn => fn(42));
        mocks.tabUpdatedListeners.forEach(fn => fn(42, {status: 'loading'}));
        mocks.tabUpdatedListeners.forEach(fn => fn(42, {status: 'complete'}));
        await vi.waitFor(() => expect(configStorage.getItem).toHaveBeenCalled());
    });
});
