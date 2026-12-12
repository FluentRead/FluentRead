import {beforeEach, describe, expect, it, vi} from 'vitest';
import {Config, normalizeConfig} from '@/src/core/config/model';
import {toDriveSyncConfig} from '@/src/core/config/driveSync';
import {createBrowserSyncAuth, type BrowserSyncStorageArea} from '@/src/platform/browser-sync/auth';
import {createBrowserSyncApi} from '@/src/platform/browser-sync/api';
import {BROWSER_SYNC_MESSAGE_TYPE, BrowserSyncError} from '@/src/platform/browser-sync/constants';
import {GOOGLE_DRIVE_APPLICATION_PASSPHRASE} from '@/src/platform/google-drive/constants';
import {createBrowserSync} from '@/src/services/config/browserSync';
import {createCloudPassphraseStore} from '@/src/services/config/cloudPassphraseStore';
import {cloudAutoSyncAlarmName, cloudAutoSyncStateKey, createCloudAutoSync} from '@/src/services/config/cloudAutoSync';
import {createBrowserSyncHandler, createBrowserSyncRuntime} from '@/src/app/background/browserSyncRuntime';
import type {ConfigStoragePort} from '@/src/platform/storage/configStorage';
import type {ConfigMutationCoordinator} from '@/src/app/background/handlers/configPersistence';
import {browserSyncClient} from '@/src/services/config/browserSyncClient';

const {
    mockBrowser,
    mockPrepareHydratedConfigForExport,
    mockSaveConfig,
    mockPrepareConfigForImport,
    mockConfigStorage,
} = vi.hoisted(() => {
    const records = new Map<string, unknown>();
    return {
        mockBrowser: {
            runtime: {
                id: 'ext-id',
                getURL: vi.fn((p: string) => `chrome-extension://ext-id/${p}`),
                sendMessage: vi.fn(),
            },
            storage: {
                sync: undefined as BrowserSyncStorageArea | undefined,
                session: undefined as unknown,
            },
            alarms: {
                onAlarm: {addListener: vi.fn()},
                get: vi.fn(async () => undefined),
                create: vi.fn(async () => undefined),
                clear: vi.fn(async () => true),
            },
            tabs: {
                onRemoved: {addListener: vi.fn()},
                onUpdated: {addListener: vi.fn()},
            },
        },
        mockPrepareHydratedConfigForExport: vi.fn(async () => ({from: 'auto', to: 'zh-Hans'})),
        mockSaveConfig: vi.fn(async () => undefined),
        mockPrepareConfigForImport: vi.fn((value: Record<string, unknown>) => ({...value, uiLanguageSetupCompleted: false})),
        mockConfigStorage: {
            getItem: vi.fn(async <T>(key: string) => (records.get(key) ?? null) as T | null),
            setItem: vi.fn(async (key: string, value: unknown) => {records.set(key, value);}),
            removeItem: vi.fn(async (key: string) => {records.delete(key);}),
            records,
        },
    };
});

vi.mock('webextension-polyfill', () => ({default: mockBrowser}));
(globalThis as unknown as {browser: typeof mockBrowser}).browser = mockBrowser;

vi.mock('@/src/services/config/store', () => ({
    config: {uiLanguageSetupCompleted: true},
    configReady: Promise.resolve(),
    prepareHydratedConfigForExport: mockPrepareHydratedConfigForExport,
    saveConfig: mockSaveConfig,
}));
vi.mock('@/src/core/config/transfer', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/src/core/config/transfer')>();
    return {
        ...actual,
        prepareConfigForImport: mockPrepareConfigForImport,
    };
});
vi.mock('@/src/platform/storage/configStorageRuntime', () => ({
    configStorage: mockConfigStorage,
}));
vi.mock('@/src/platform/storage/personalCorrectionRepository', () => ({
    PersonalCorrectionRepository: class {
        listAll = vi.fn(async () => []);
        importMerged = vi.fn(async () => undefined);
    },
}));
vi.mock('@/src/features/vocabulary/repository', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/src/features/vocabulary/repository')>();
    return {
        ...actual,
        vocabularyBook: {
            listAll: vi.fn(async () => []),
            importEntries: vi.fn(async () => undefined),
        },
    };
});
vi.mock('@/src/features/vocabulary/materialRepository', () => ({
    MaterialRepository: class {
        listAll = vi.fn(async () => []);
        importMaterials = vi.fn(async () => undefined);
    },
}));

function createMemorySyncStorage(): BrowserSyncStorageArea {
    const data = new Map<string, unknown>();
    return {
        get: vi.fn(async () => Object.fromEntries(data.entries())),
        set: vi.fn(async items => {for (const [k, v] of Object.entries(items)) data.set(k, v);}),
        remove: vi.fn(async keys => {for (const k of Array.isArray(keys) ? keys : [keys]) data.delete(k);}),
    };
}

const makeConfig = (patch: Record<string, unknown> = {}) =>
    toDriveSyncConfig(normalizeConfig({...new Config(), videoServiceDefaultMigrated: true, ...patch}));

describe('浏览器原生同步服务、客户端与后台运行时', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockConfigStorage.records.clear();
    });

    it('强制隐私护栏：未启用自定义 E2EE 口令时严禁上传敏感凭据，启用后允许完整同步与配额查询', async () => {
        const storage = createMemorySyncStorage();
        const auth = createBrowserSyncAuth({storage});
        const api = createBrowserSyncApi({now: () => 1_700_000_000_000});
        let local = makeConfig({token: {openai: 'fixture-secret-key'}});
        let state: unknown = null;

        const service = createBrowserSync({
            auth,
            api,
            inspectQuota: () => api.inspectQuota(storage),
            snapshot: async () => structuredClone(local),
            apply: async value => {local = structuredClone(value);},
            readState: async () => state,
            writeState: async next => {state = next;},
            now: () => 1_700_000_000_000,
        });

        // 1. 兼容模式上传普通设置成功
        const basicPreview = await service.prepare(GOOGLE_DRIVE_APPLICATION_PASSPHRASE, 1, 'page-a', false);
        expect(basicPreview.hasRemote).toBe(false);
        await service.commit(basicPreview.id, GOOGLE_DRIVE_APPLICATION_PASSPHRASE, 'upload', {}, 1, 'page-a');

        // 2. 兼容模式请求同步敏感凭据必须被拒绝（passphrase-required）
        await expect(
            service.prepare(GOOGLE_DRIVE_APPLICATION_PASSPHRASE, 1, 'page-a', true),
        ).rejects.toMatchObject({code: 'passphrase-required'});

        // 3. 启用自定义 E2EE 口令后允许同步敏感凭据
        const customPassphrase = 'My-Strong-Custom-Passphrase-2026!';
        const sensitivePreview = await service.prepare(customPassphrase, 1, 'page-a', true, {
            keyMode: 'custom',
            legacyPassphrase: GOOGLE_DRIVE_APPLICATION_PASSPHRASE,
        });
        expect(sensitivePreview.includeSensitive).toBe(true);
        await service.commit(sensitivePreview.id, customPassphrase, 'upload', {}, 1, 'page-a', {
            keyMode: 'custom',
            legacyPassphrase: GOOGLE_DRIVE_APPLICATION_PASSPHRASE,
        });

        const quota = await service.quotaStatus();
        expect(quota.available).toBe(true);
        expect(quota.hasRemote).toBe(true);
        expect(quota.usedBytes).toBeGreaterThan(0);
    });

    it('后台消息处理器校验可信来源、暴露 quotaStatus 并映射 BrowserSyncError', async () => {
        const storage = createMemorySyncStorage();
        const auth = createBrowserSyncAuth({storage});
        const api = createBrowserSyncApi();
        let state: unknown = null;
        const service = createBrowserSync({
            auth,
            api,
            inspectQuota: () => api.inspectQuota(storage),
            snapshot: async () => makeConfig(),
            apply: async () => undefined,
            readState: async () => state,
            writeState: async next => {state = next;},
            now: () => 1_700_000_000_000,
        });
        const storagePort = mockConfigStorage as unknown as Pick<ConfigStoragePort, 'getItem' | 'setItem' | 'removeItem'>;
        const passphrases = createCloudPassphraseStore({
            provider: 'browser-sync',
            deviceStorage: storagePort,
        });
        const autoSync = createCloudAutoSync({
            storage: storagePort,
            alarmName: cloudAutoSyncAlarmName('browser-sync'),
            stateKey: cloudAutoSyncStateKey('browser-sync'),
            isAvailable: async () => true,
            resolvePassphrase: () => passphrases.resolveForSync(),
            prepare: (p, inc, opts) => service.prepare(p, undefined, 'auto', inc, opts),
            commit: (id, p, dir, choices, opts) => service.commit(id, p, dir, choices, undefined, 'auto', opts),
            cancel: id => service.cancel(id, undefined, 'auto'),
            isOnline: () => true,
            now: () => 1_700_000_000_000,
        });

        const denied = createBrowserSyncHandler(service, () => false);
        expect(await denied.handle({type: BROWSER_SYNC_MESSAGE_TYPE, clientId: 'c1', action: 'quotaStatus'}, {})).toMatchObject({
            success: false,
            errorKey: 'settings.browserSync.error.trusted',
        });

        const handler = createBrowserSyncHandler(service, () => true, {passphrases, autoSync});
        expect(await handler.handle({type: BROWSER_SYNC_MESSAGE_TYPE, clientId: 'c1', action: 'quotaStatus'}, {})).toMatchObject({
            success: true,
            data: {available: true, hasRemote: false, usedBytes: 0},
        });
        expect(await handler.handle({type: BROWSER_SYNC_MESSAGE_TYPE, clientId: 'c1', action: 'autoSyncStatus'}, {})).toMatchObject({
            success: true,
            data: {enabled: false},
        });

        // 兼容模式敏感同步错误映射为 e2ee.passphraseRequired
        expect(await handler.handle({
            type: BROWSER_SYNC_MESSAGE_TYPE,
            clientId: 'c1',
            action: 'prepare',
            includeSensitive: true,
        }, {})).toMatchObject({
            success: false,
            errorKey: 'settings.cloud.e2ee.passphraseRequired',
        });

        // BrowserSyncError 映射为受控 errorKey
        const failingService = {
            ...service,
            quotaStatus: vi.fn()
                .mockRejectedValueOnce(new BrowserSyncError('quota', 'quota exceeded'))
                .mockRejectedValueOnce(new Error('unexpected internal')),
        };
        const errorHandler = createBrowserSyncHandler(failingService, () => true);
        expect(await errorHandler.handle({type: BROWSER_SYNC_MESSAGE_TYPE, clientId: 'c1', action: 'quotaStatus'}, {})).toMatchObject({
            success: false,
            errorKey: 'settings.browserSync.error.quota',
        });
        expect(await errorHandler.handle({type: BROWSER_SYNC_MESSAGE_TYPE, clientId: 'c1', action: 'quotaStatus'}, {})).toMatchObject({
            success: false,
        });
    });

    it('客户端正确代理 quotaStatus 与 autoSync 动作，后台运行时完整装配事件与配置导入', async () => {
        mockBrowser.runtime.sendMessage.mockResolvedValue({
            success: true,
            data: {available: true, hasRemote: false, usedBytes: 0, maxBytes: 92_000, percent: 0, chunkCount: 0, fits: true, modifiedTime: null},
        });
        const quota = await browserSyncClient.quotaStatus();
        expect(quota.available).toBe(true);
        expect(mockBrowser.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
            type: BROWSER_SYNC_MESSAGE_TYPE,
            action: 'quotaStatus',
        }));

        mockBrowser.runtime.sendMessage.mockResolvedValue({success: true, data: {enabled: true}});
        await browserSyncClient.autoSyncStatus();
        await browserSyncClient.configureAutoSync({enabled: true, intervalMinutes: 60});
        await browserSyncClient.runAutoSyncNow();
        expect(mockBrowser.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({action: 'runAutoSyncNow'}));

        // 装配真实后台运行时并覆盖 apply、tabs 回调、mutations.run 与 autoSync 回调
        const syncStorage = createMemorySyncStorage();
        const removedListeners: Array<(tabId: number) => void> = [];
        const updatedListeners: Array<(tabId: number, change: {status?: string}) => void> = [];
        mockBrowser.storage.sync = syncStorage;
        mockBrowser.tabs.onRemoved.addListener.mockImplementation((fn: (tabId: number) => void) => removedListeners.push(fn));
        mockBrowser.tabs.onUpdated.addListener.mockImplementation((fn: (tabId: number, change: {status?: string}) => void) => updatedListeners.push(fn));

        const runSpy = vi.fn();
        const mutations: ConfigMutationCoordinator = {
            run: async <T>(op: () => Promise<T>) => {
                runSpy();
                return op();
            },
        };
        const runtimeHandler = createBrowserSyncRuntime(mutations);
        const trustedSender = {id: 'ext-id', url: 'chrome-extension://ext-id/options.html', tab: {id: 9}};

        expect(await runtimeHandler.handle({type: BROWSER_SYNC_MESSAGE_TYPE, clientId: 'rt-1', action: 'status'}, {sender: trustedSender})).toMatchObject({
            success: true,
            data: {available: true},
        });
        expect(await runtimeHandler.handle({type: BROWSER_SYNC_MESSAGE_TYPE, clientId: 'rt-1', action: 'quotaStatus'}, {sender: trustedSender})).toMatchObject({
            success: true,
        });

        // 预览并通过 mutations.run 提交上传
        const prepared = await runtimeHandler.handle({
            type: BROWSER_SYNC_MESSAGE_TYPE,
            clientId: 'rt-1',
            action: 'prepare',
            includeSensitive: false,
        }, {sender: trustedSender}) as {success: true; data: {id: string}};
        expect(prepared.success).toBe(true);
        const committed = await runtimeHandler.handle({
            type: BROWSER_SYNC_MESSAGE_TYPE,
            clientId: 'rt-1',
            action: 'commit',
            id: prepared.data.id,
            direction: 'upload',
            choices: {},
        }, {sender: trustedSender}) as {success: boolean};
        expect(committed.success).toBe(true);
        expect(runSpy).not.toHaveBeenCalled();

        // 修改本地配置再触发下载，确保进入 apply() 并覆盖导入失败与成功分支
        mockPrepareHydratedConfigForExport.mockResolvedValue({from: 'en', to: 'ja'});
        const preparedDown = await runtimeHandler.handle({
            type: BROWSER_SYNC_MESSAGE_TYPE,
            clientId: 'rt-1',
            action: 'prepare',
            includeSensitive: false,
        }, {sender: trustedSender}) as {success: true; data: {id: string}};
        mockPrepareConfigForImport.mockReturnValueOnce(null as never);
        const failedDown = await runtimeHandler.handle({
            type: BROWSER_SYNC_MESSAGE_TYPE,
            clientId: 'rt-1',
            action: 'commit',
            id: preparedDown.data.id,
            direction: 'download',
            choices: {},
        }, {sender: trustedSender}) as {success: boolean};
        expect(failedDown.success).toBe(false);

        const preparedDownOk = await runtimeHandler.handle({
            type: BROWSER_SYNC_MESSAGE_TYPE,
            clientId: 'rt-1',
            action: 'prepare',
            includeSensitive: false,
        }, {sender: trustedSender}) as {success: true; data: {id: string}};
        const okDown = await runtimeHandler.handle({
            type: BROWSER_SYNC_MESSAGE_TYPE,
            clientId: 'rt-1',
            action: 'commit',
            id: preparedDownOk.data.id,
            direction: 'download',
            choices: {},
        }, {sender: trustedSender}) as {success: boolean};
        expect(okDown.success).toBe(true);
        expect(runSpy).toHaveBeenCalled();
        expect(mockSaveConfig).toHaveBeenCalled();

        // 触发 autoSync runAutoSyncNow 覆盖自动同步回调（prepare/commit/cancel/isAvailable/isOnline）
        mockPrepareHydratedConfigForExport.mockResolvedValue({from: 'fr', to: 'de'});
        const autoRun = await runtimeHandler.handle({
            type: BROWSER_SYNC_MESSAGE_TYPE,
            clientId: 'rt-1',
            action: 'runAutoSyncNow',
        }, {sender: trustedSender}) as {success: boolean};
        expect(autoRun.success).toBe(true);
        // 触发 autoSync runAutoSyncNow：当检测到无基线冲突时调用 autoSync.cancel 回调
        mockConfigStorage.records.delete('local:browserNativeEncryptedSyncState');
        mockPrepareHydratedConfigForExport.mockResolvedValue({from: 'es', to: 'ko'});
        const autoRunConflict = await runtimeHandler.handle({
            type: BROWSER_SYNC_MESSAGE_TYPE,
            clientId: 'rt-1',
            action: 'runAutoSyncNow',
        }, {sender: trustedSender}) as {success: true; data: {state: string}};
        expect(autoRunConflict.success).toBe(true);
        expect(autoRunConflict.data.state).toBe('conflict');

        // 触发页签关闭和刷新监听（包括存储报错时的 ignoreAsyncError 分支）
        const pendingTabPreview = await runtimeHandler.handle({
            type: BROWSER_SYNC_MESSAGE_TYPE,
            clientId: 'rt-1',
            action: 'prepare',
            includeSensitive: false,
        }, {sender: trustedSender});
        expect(pendingTabPreview).toMatchObject({success: true});
        const callsBeforeTabCancel = mockConfigStorage.getItem.mock.calls.length;
        mockConfigStorage.getItem
            .mockRejectedValueOnce(new Error('storage busy'))
            .mockRejectedValueOnce(new Error('storage busy'));
        removedListeners[0]?.(9);
        updatedListeners[0]?.(9, {status: 'complete'});
        updatedListeners[0]?.(9, {status: 'loading'});
        await vi.waitFor(() => expect(mockConfigStorage.getItem.mock.calls.length).toBeGreaterThanOrEqual(callsBeforeTabCancel + 2));
    });
});
