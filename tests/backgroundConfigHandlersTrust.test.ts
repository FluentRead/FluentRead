import {describe, expect, it, vi} from 'vitest';
import {Config} from '@/src/core/config/model';
import type {ConfigStoragePort} from '@/src/platform/storage/configStorage';
import {createConfigAuthority} from '@/src/services/config/authority';
import {createConfigHistoryRuntime, CONFIG_HISTORY_STORAGE_KEY} from '@/src/services/config/historyRuntime';
import {createConfigHistoryHandler, CONFIG_HISTORY_MESSAGE_TYPE} from '@/src/app/background/handlers/configHistory';
import {createConfigAutoBackupRestoreHandler, CONFIG_AUTO_BACKUP_RESTORE_MESSAGE_TYPE} from '@/src/app/background/handlers/configAutoBackup';
import {createBackgroundMessageRouter, createBackgroundRuntimeMessageListener} from '@/src/services/messaging/backgroundRouter';
import type {ConfigPersistenceContext} from '@/src/app/background/handlers/configPersistence';

describe('配置历史与自动备份后台 handler 发送者信任校验', () => {
    const isExtensionUrl = (url: string) => url.startsWith('chrome-extension://ext-id/');

    it('configHistoryAction 拒绝网页/缺失/非字符串 sender，放行扩展页面 sender', async () => {
        const apply = vi.fn(async () => ({cursor: 0}));
        const handler = createConfigHistoryHandler(apply, isExtensionUrl);

        for (const context of [
            {},
            {sender: {}},
            {sender: {url: 123 as unknown as string}},
            {sender: {url: 'https://evil.example/page'}},
            {sender: {url: 'chrome-extension://other-ext/options.html'}},
        ]) {
            await expect(handler.handle(
                {type: CONFIG_HISTORY_MESSAGE_TYPE, action: 'undo'},
                context as ConfigPersistenceContext,
            )).resolves.toEqual({success: false, error: '当前上下文无权操作配置历史'});
        }
        expect(apply).not.toHaveBeenCalled();

        await expect(handler.handle(
            {type: CONFIG_HISTORY_MESSAGE_TYPE, action: 'undo'},
            {sender: {url: 'chrome-extension://ext-id/options.html'}},
        )).resolves.toEqual({success: true, history: {cursor: 0}});
        expect(apply).toHaveBeenCalledOnce();
    });

    it('configAutoBackupRestore 拒绝网页/缺失/非字符串 sender，放行扩展页面 sender', async () => {
        const restore = vi.fn(async () => ({restored: 1}));
        const handler = createConfigAutoBackupRestoreHandler(restore, isExtensionUrl);

        for (const context of [
            {},
            {sender: {}},
            {sender: {url: null as unknown as string}},
            {sender: {url: 'https://evil.example/page'}},
        ]) {
            await expect(handler.handle(
                {type: CONFIG_AUTO_BACKUP_RESTORE_MESSAGE_TYPE, version: 1},
                context as ConfigPersistenceContext,
            )).resolves.toEqual({success: false, error: '当前上下文无权恢复自动配置备份'});
        }
        expect(restore).not.toHaveBeenCalled();

        await expect(handler.handle(
            {type: CONFIG_AUTO_BACKUP_RESTORE_MESSAGE_TYPE, version: 1},
            {sender: {url: 'chrome-extension://ext-id/options.html'}},
        )).resolves.toEqual({success: true, result: {restored: 1}});
        expect(restore).toHaveBeenCalledWith(1);
    });

    it('后台路由器组装中 content sender 无法通过 configHistoryAction/configAutoBackupRestore 绕过读取隔离', async () => {
        const apply = vi.fn(async () => ({entries: ['secret']}));
        const restore = vi.fn(async () => ({backups: ['secret']}));
        const listener = createBackgroundRuntimeMessageListener(
            createBackgroundMessageRouter([
                createConfigHistoryHandler(apply, isExtensionUrl),
                createConfigAutoBackupRestoreHandler(restore, isExtensionUrl),
            ]),
            sender => ({sender} as ConfigPersistenceContext),
        );
        const webSender = {url: 'https://example.test/page', tab: {id: 1}};
        expect(await listener({type: CONFIG_HISTORY_MESSAGE_TYPE, action: 'undo'}, webSender))
            .toEqual({success: false, error: '当前上下文无权操作配置历史'});
        expect(await listener({type: CONFIG_AUTO_BACKUP_RESTORE_MESSAGE_TYPE, version: 1}, webSender))
            .toEqual({success: false, error: '当前上下文无权恢复自动配置备份'});
        expect(apply).not.toHaveBeenCalled();
        expect(restore).not.toHaveBeenCalled();
    });
});

describe('historyRuntime 初始读取失败写保护与同值通知去重', () => {
    it('初始读取失败后拒绝覆盖已有历史，存储恢复后无损合并且同步 watch 回声不重复通知订阅者', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const backing = new Map<string, unknown>();
        const watchers = new Map<string, Set<(value: unknown) => void>>();
        let currentConfig = new Config();

        const existingHistory = {
            schemaVersion: 1,
            entries: [
                {version: 3, savedAt: '2026-12-01T00:00:00.000Z', config: {...new Config(), to: 'ja'}},
                {version: 4, savedAt: '2026-12-02T00:00:00.000Z', config: {...new Config(), to: 'ko'}},
            ],
            cursor: 1,
            nextVersion: 5,
        };
        backing.set(CONFIG_HISTORY_STORAGE_KEY, structuredClone(existingHistory));

        let remainingReadFailures = 2;
        const setItem = vi.fn(async (key: string, value: unknown) => {
            const copy = structuredClone(value);
            backing.set(key, copy);
            watchers.get(key)?.forEach(cb => cb(copy));
        });
        const getItem = vi.fn(async (key: string): Promise<unknown> => {
            if (remainingReadFailures > 0) {
                remainingReadFailures -= 1;
                throw new Error('transient idb read failure');
            }
            return backing.has(key) ? structuredClone(backing.get(key)) : null;
        });
        const storage: Pick<ConfigStoragePort, 'getItem' | 'setItem' | 'watch'> = {
            getItem: <T>(key: string) => getItem(key) as Promise<T | null>,
            setItem,
            watch: <T>(key: string, cb: (value: T | null) => void) => {
                const listener = (value: unknown) => cb(value as T | null);
                const set = watchers.get(key) || new Set();
                set.add(listener);
                watchers.set(key, set);
                return () => set.delete(listener);
            },
        };

        try {
            const runtime = createConfigHistoryRuntime({
                storage,
                ready: async () => undefined,
                getConfig: () => currentConfig,
                getRevision: () => 1,
                isTrusted: () => true,
                isWriteOwner: () => true,
                commit: async (next) => { currentConfig = next; },
            });

            await runtime.ready;
            expect(setItem).not.toHaveBeenCalled();

            // 存储依然失败时，flushSnapshot 必须拒绝且不得调用 setItem 覆盖既有历史
            await expect(runtime.flushSnapshot({...new Config(), to: 'fr'} as never))
                .rejects.toThrow('transient idb read failure');
            expect(setItem).not.toHaveBeenCalled();
            expect(backing.get(CONFIG_HISTORY_STORAGE_KEY)).toEqual(existingHistory);

            // 存储恢复可读后，订阅监听并追加新快照：先恢复 v3/v4，再追加 v5；
            // 且同步 watch 回声 + queueHistoryWrite 完成后总共只触发一次新增通知（不重复通知）。
            const listener = vi.fn();
            const unsub = runtime.subscribe(listener);
            expect(listener).toHaveBeenCalledTimes(1);
            listener.mockClear();

            await runtime.flushSnapshot({...new Config(), to: 'fr'} as never);
            expect(runtime.getSnapshot().entries.map(e => e.version)).toEqual([3, 4, 5]);
            expect(setItem).toHaveBeenCalledOnce();
            // 一次通知给恢复的 v3/v4，一次通知给写入的 v5；queueHistoryWrite 完成后的二次 setHistoryState 不再重复通知
            expect(listener).toHaveBeenCalledTimes(2);
            unsub();

            // 初始读取失败且恢复后存储原本为空（null）时，applyAction 正常恢复可读状态
            backing.clear();
            remainingReadFailures = 1;
            const emptyRuntime = createConfigHistoryRuntime({
                storage,
                ready: async () => undefined,
                getConfig: () => currentConfig,
                getRevision: () => 1,
                isTrusted: () => true,
                isWriteOwner: () => true,
                commit: async (next) => { currentConfig = next; },
            });
            await emptyRuntime.ready;
            await expect(emptyRuntime.applyAction('undo')).resolves.toMatchObject({cursor: 0});
        } finally {
            errorSpy.mockRestore();
        }
    });
});

describe('authorityPersistence 计数幂等日志在 writeQueue 临界区内原子更新', () => {
    it('incrementConfigCount 后立即排队的 saveConfig 保留刚刚提交的 operationId，重试不重复累加', async () => {
        const backing = new Map<string, unknown>();
        const watchers = new Map<string, Set<(value: unknown) => void>>();
        const storage: ConfigStoragePort = {
            writeOwner: true,
            async getItem<T>(key: string) {
                return (backing.has(key) ? structuredClone(backing.get(key)) : null) as T | null;
            },
            async setItem(key: string, value: unknown) {
                const copy = structuredClone(value);
                backing.set(key, copy);
                watchers.get(key)?.forEach(cb => cb(copy));
            },
            async removeItem(key: string) { backing.delete(key); },
            watch(key, cb) {
                const set = watchers.get(key) || new Set();
                set.add(cb as (value: unknown) => void);
                watchers.set(key, set);
                return () => set.delete(cb as (value: unknown) => void);
            },
        };
        const authority = createConfigAuthority({
            storage,
            trustedContext: true,
            client: () => ({
                queue: Promise.resolve(),
                deferStoredChange: () => false,
                acceptStoredChange: () => true,
                overlayPendingCredentialEdits: (value: unknown) => value,
            }) as never,
            history: () => ({
                ready: Promise.resolve(),
                schedule: () => undefined,
                flush: async () => undefined,
                flushSnapshot: async () => undefined,
            }) as never,
        });
        await authority.start();

        const countPromise = authority.incrementConfigCount(3, 'op-race-1');
        const savePromise = authority.saveConfig({...authority.config, to: 'ja'});
        expect(await countPromise).toBe(3);
        await savePromise;

        const stored = backing.get('local:config') as Record<string, unknown>;
        expect(stored.to).toBe('ja');
        expect(stored.count).toBe(3);
        expect(stored.__fluentCountOperations).toEqual([{id: 'op-race-1', delta: 3, count: 3}]);

        // 同 operationId 再次提交必须幂等返回 3，不重复累加
        expect(await authority.incrementConfigCount(3, 'op-race-1')).toBe(3);
        expect(authority.config.count).toBe(3);
    });
});

describe('configMessageHandlers 组合层安全 wiring（watch 驱逐与信任校验）', () => {
    it('configStorage 提供 watch 时挂载在途读驱逐监听，且拒绝网页上下文恢复历史/自动备份', async () => {
        vi.resetModules();
        const watchers = new Map<string, () => void>();
        const watch = vi.fn((key: string, cb: () => void) => {
            watchers.set(key, cb);
            return () => watchers.delete(key);
        });
        const getItem = vi.fn(async () => ({on: true}));
        vi.doMock('@/src/platform/storage/configStorageRuntime', () => ({
            configStorage: {getItem, watch},
        }));
        vi.doMock('@/src/services/config/store', () => ({
            config: {uiLanguageSetupCompleted: true},
            configReady: Promise.resolve(),
            configHistoryReady: Promise.resolve(),
            getConfigRevision: () => 1,
            prepareConfigSaveRequest: vi.fn(),
            prepareConfigPatchRequest: vi.fn(),
            saveConfig: vi.fn(),
            subscribeConfig: vi.fn(() => () => {}),
            incrementConfigCount: vi.fn(),
            applyConfigHistoryAction: vi.fn(async () => ({cursor: 0})),
        }));
        vi.doMock('@/src/services/config/autoBackupStore', () => ({
            configAutoBackupsReady: Promise.resolve(),
            restoreConfigAutoBackup: vi.fn(async () => ({backups: {}, history: {}})),
        }));
        const stubRuntime = () => () => ({type: `stub-${Math.random()}`, handle: vi.fn()});
        vi.doMock('@/src/app/background/googleDriveSyncRuntime', () => ({createGoogleDriveSyncRuntime: stubRuntime()}));
        vi.doMock('@/src/app/background/webDavBackupRuntime', () => ({createWebDavBackupRuntime: stubRuntime()}));
        vi.doMock('@/src/app/background/oneDriveSyncRuntime', () => ({createOneDriveSyncRuntime: stubRuntime()}));
        vi.doMock('@/src/app/background/dropboxSyncRuntime', () => ({createDropboxSyncRuntime: stubRuntime()}));
        vi.doMock('@/src/app/background/browserSyncRuntime', () => ({createBrowserSyncRuntime: stubRuntime()}));
        vi.doMock('@/src/app/background/githubGistSyncRuntime', () => ({createGitHubGistSyncRuntime: stubRuntime()}));
        vi.doMock('@/src/app/background/fluentReadCloudRuntime', () => ({createFluentReadCloudRuntime: stubRuntime()}));
        vi.stubGlobal('browser', {runtime: {id: 'ext-id', getURL: (path: string) => `chrome-extension://ext-id${path}`}});
        try {
            const {createConfigBackgroundHandlers} = await import('@/src/app/background/configMessageHandlers');
            const handlers = createConfigBackgroundHandlers();
            expect(watch).toHaveBeenCalled();
            expect(watchers.has('local:config')).toBe(true);
            watchers.get('local:config')?.();

            const listener = createBackgroundRuntimeMessageListener(
                createBackgroundMessageRouter(handlers),
                sender => ({sender} as ConfigPersistenceContext),
            );
            expect(await listener({type: CONFIG_HISTORY_MESSAGE_TYPE, action: 'undo'}, {url: 'https://evil.example/'}))
                .toEqual({success: false, error: '当前上下文无权操作配置历史'});
            expect(await listener({type: CONFIG_AUTO_BACKUP_RESTORE_MESSAGE_TYPE, version: 1}, {url: 'https://evil.example/'}))
                .toEqual({success: false, error: '当前上下文无权恢复自动配置备份'});
        } finally {
            vi.unstubAllGlobals();
            vi.doUnmock('@/src/platform/storage/configStorageRuntime');
            vi.doUnmock('@/src/services/config/store');
            vi.doUnmock('@/src/services/config/autoBackupStore');
            vi.doUnmock('@/src/app/background/googleDriveSyncRuntime');
            vi.doUnmock('@/src/app/background/webDavBackupRuntime');
            vi.doUnmock('@/src/app/background/oneDriveSyncRuntime');
            vi.doUnmock('@/src/app/background/dropboxSyncRuntime');
            vi.doUnmock('@/src/app/background/browserSyncRuntime');
            vi.doUnmock('@/src/app/background/githubGistSyncRuntime');
            vi.doUnmock('@/src/app/background/fluentReadCloudRuntime');
        }
    });
});
