import {describe, expect, it, vi} from 'vitest';

vi.mock('@/src/platform/storage/configStorageRuntime', () => ({
    configStorage: {
        writeOwner: false,
        getItem: async () => null,
        setItem: async () => undefined,
        removeItem: async () => undefined,
        watch: () => () => undefined,
    },
}));

import {installConfigStorageBroadcast} from '@/src/app/background/configStorageBroadcast';
import {createConfigStorageReadHandler, createPopupStartupHandler} from '@/src/app/background/handlers/configStorage';
import {
    CONFIG_INDEXED_DB_KEYS,
    CONFIG_STORAGE_CHANGED_MESSAGE,
    CONFIG_STORAGE_READ_MESSAGE,
    type ConfigStoragePort,
} from '@/src/platform/storage/configStorage';

describe('后台配置 IndexedDB 读取 handler', () => {
    it('网页快照去除仅供后台去重的计数幂等日志，扩展页面保持原始记录', async () => {
        const record = {marker: 'value', count: 3, __fluentCountOperations: [{id: 'count-1', delta: 1, count: 3}]};
        const handler = createConfigStorageReadHandler({
            ready: Promise.resolve(),
            read: vi.fn(async () => record),
            isExtensionUrl: url => url.startsWith('chrome-extension://fluentread/'),
        });
        await expect(handler.handle(
            {type: CONFIG_STORAGE_READ_MESSAGE, key: 'local:config'},
            {sender: {url: 'https://example.com/page'}},
        )).resolves.toEqual({success: true, value: {marker: 'value', count: 3}});
        await expect(handler.handle(
            {type: CONFIG_STORAGE_READ_MESSAGE, key: 'local:config'},
            {sender: {url: 'chrome-extension://fluentread/options.html'}},
        )).resolves.toEqual({success: true, value: record});
    });

    it('content 只取得无凭据主配置，其他记录只允许扩展自身页面', async () => {
        const read = vi.fn(async key => ({
            recordKey: key,
            marker: 'value',
            token: {openai: 'legacy-secret'},
            nested: {apiKey: 'nested-secret', safe: true},
        }));
        const handler = createConfigStorageReadHandler({
            ready: Promise.resolve(),
            read,
            isExtensionUrl: url => url.startsWith('chrome-extension://fluentread/'),
        });

        await expect(handler.handle(
            {type: CONFIG_STORAGE_READ_MESSAGE, key: 'local:config'},
            {sender: {url: 'https://example.com/page'}},
        )).resolves.toEqual({
            success: true,
            value: {recordKey: 'local:config', marker: 'value', nested: {safe: true}},
        });
        await expect(handler.handle(
            {type: CONFIG_STORAGE_READ_MESSAGE, key: 'session:credentials'},
            {sender: {url: 'https://example.com/page'}},
        )).rejects.toThrow('无权读取配置凭据');
        await expect(handler.handle(
            {type: CONFIG_STORAGE_READ_MESSAGE, key: 'local:configHistory'},
            {sender: {url: 'https://example.com/page'}},
        )).rejects.toThrow('无权读取该配置记录');
        await expect(handler.handle(
            {type: CONFIG_STORAGE_READ_MESSAGE, key: 'local:credentials'},
            {sender: {url: 'chrome-extension://fluentread/options.html'}},
        )).resolves.toEqual({
            success: true,
            value: {
                recordKey: 'local:credentials',
                marker: 'value',
                token: {openai: 'legacy-secret'},
                nested: {apiKey: 'nested-secret', safe: true},
            },
        });
    });

    it('拒绝未知、空或非字符串键，并在读取前等待仓库 ready', async () => {
        let release!: () => void;
        const ready = new Promise<void>(resolve => { release = resolve; });
        const read = vi.fn().mockResolvedValue(null);
        const handler = createConfigStorageReadHandler({
            ready,
            read,
            isExtensionUrl: () => true,
        });
        const pending = handler.handle(
            {type: CONFIG_STORAGE_READ_MESSAGE, key: 'local:configHistory'},
            {sender: {}},
        );
        expect(read).not.toHaveBeenCalled();
        release();
        await expect(pending).resolves.toEqual({success: true, value: null});
        expect(read).toHaveBeenCalledWith('local:configHistory');

        for (const key of [undefined, '', 42, 'local:unknown']) {
            await expect(handler.handle(
                {type: CONFIG_STORAGE_READ_MESSAGE, key},
                {},
            )).rejects.toThrow('读取键无效');
        }
    });

    it('并发网页回读同一键时合并单次仓库读取并复用脱敏投影，登记失败不阻断读取', async () => {
        let releaseRead!: (value: unknown) => void;
        const read = vi.fn(() => new Promise(resolve => { releaseRead = resolve; }));
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const handler = createConfigStorageReadHandler({
            ready: Promise.resolve(),
            read,
            isExtensionUrl: url => url.startsWith('chrome-extension://fluentread/'),
            registerContentReceiver: vi.fn().mockRejectedValue(new Error('register failed')),
        });
        const first = handler.handle(
            {type: CONFIG_STORAGE_READ_MESSAGE, key: 'local:config'},
            {sender: {url: 'https://a.example', tab: {id: 1}}},
        );
        const second = handler.handle(
            {type: CONFIG_STORAGE_READ_MESSAGE, key: 'local:config'},
            {sender: {url: 'https://b.example', tab: {id: 2}}},
        );
        await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
        releaseRead({on: true, token: {openai: 'secret'}, __fluentCountOperations: [{id: 'op-1'}]});
        const [r1, r2] = await Promise.all([first, second]);
        expect(read).toHaveBeenCalledTimes(1);
        expect(r1).toEqual({success: true, value: {on: true}});
        expect(r2).toEqual({success: true, value: {on: true}});
        expect(warn).toHaveBeenCalledWith('[FluentRead] 网页配置通知登记失败');
    });

    it('写入触发 watch 时立即驱逐在途读缓存，后续读请求获取最新 revision 且不被旧读清理误删', async () => {
        const listeners = new Map<string, () => void>();
        const resolvers: Array<(value: unknown) => void> = [];
        const read = vi.fn(() => new Promise(resolve => { resolvers.push(resolve); }));
        const handler = createConfigStorageReadHandler({
            ready: Promise.resolve(),
            read,
            isExtensionUrl: url => url.startsWith('chrome-extension://fluentread/'),
            watch: (key, listener) => {
                listeners.set(key, listener);
                return () => listeners.delete(key);
            },
        });

        // 读 A 在 Rev 5 启动并挂起
        const readA = handler.handle(
            {type: CONFIG_STORAGE_READ_MESSAGE, key: 'local:config'},
            {sender: {url: 'chrome-extension://fluentread/popup.html'}},
        );
        await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));

        // 后台写入 Rev 6 触发 watch -> 驱逐读 A 的在途缓存
        listeners.get('local:config')?.();

        // 读 B 在 Rev 6 后到达 -> 必须发起新的仓库读取而非复用读 A
        const readB = handler.handle(
            {type: CONFIG_STORAGE_READ_MESSAGE, key: 'local:config'},
            {sender: {url: 'chrome-extension://fluentread/options.html'}},
        );
        await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));

        // 读 A 先返回 Rev 5，其 cleanup 不得删除读 B 的在途条目；随后读 C 应与读 B 合并
        resolvers[0]!({on: true, __fluentConfigRevision: 5});
        expect(await readA).toEqual({success: true, value: {on: true, __fluentConfigRevision: 5}});

        const readC = handler.handle(
            {type: CONFIG_STORAGE_READ_MESSAGE, key: 'local:config'},
            {sender: {url: 'chrome-extension://fluentread/options.html'}},
        );
        await Promise.resolve();
        expect(read).toHaveBeenCalledTimes(2);

        resolvers[1]!({on: false, __fluentConfigRevision: 6});
        expect(await readB).toEqual({success: true, value: {on: false, __fluentConfigRevision: 6}});
        expect(await readC).toEqual({success: true, value: {on: false, __fluentConfigRevision: 6}});
    });
});

describe('Popup 启动提示', () => {
    it('等待后台配置初始化后只返回最新引导状态', async () => {
        let release!: () => void;
        let setupCompleted = false;
        const getSetupCompleted = vi.fn(() => setupCompleted);
        const handler = createPopupStartupHandler({
            ready: new Promise<void>(resolve => { release = resolve; }),
            getSetupCompleted,
            isExtensionUrl: url => url.startsWith('chrome-extension://fluentread/'),
        });
        const pending = handler.handle({type: 'popupStartup'}, {sender: {url: 'chrome-extension://fluentread/popup.html'}});
        expect(getSetupCompleted).not.toHaveBeenCalled();
        setupCompleted = true;
        release();
        await expect(pending).resolves.toEqual({success: true, uiLanguageSetupCompleted: true});
        setupCompleted = false;
        await expect(handler.handle({type: 'popupStartup'}, {sender: {url: 'chrome-extension://fluentread/popup.html'}}))
            .resolves.toEqual({success: true, uiLanguageSetupCompleted: false});
    });

    it('拒绝外部页面或缺失 sender，不读取引导状态', async () => {
        const getSetupCompleted = vi.fn(() => true);
        const handler = createPopupStartupHandler({
            ready: Promise.resolve(), getSetupCompleted,
            isExtensionUrl: url => url.startsWith('chrome-extension://fluentread/'),
        });
        for (const context of [{}, {sender: {url: 'https://example.com'}}]) {
            await expect(handler.handle({type: 'popupStartup'}, context)).rejects.toThrow('无权读取菜单启动提示');
        }
        expect(getSetupCompleted).not.toHaveBeenCalled();
    });
});

function createStorageWatchHarness() {
    const watchers = new Map<string, (value: unknown, previousValue?: unknown) => void>();
    const unsubscribers = new Map<string, ReturnType<typeof vi.fn>>();
    const storage: ConfigStoragePort = {
        getItem: vi.fn(),
        setItem: vi.fn(),
        removeItem: vi.fn(),
        watch: vi.fn((key: string, listener: (value: unknown, previousValue?: unknown) => void) => {
            watchers.set(key, listener);
            const unsubscribe = vi.fn();
            unsubscribers.set(key, unsubscribe);
            return unsubscribe;
        }),
    };
    return {storage, watchers, unsubscribers};
}

describe('后台配置变化广播', () => {
    it('所有键只向扩展页面广播键名，主配置额外通知所有 content tab', async () => {
        const harness = createStorageWatchHarness();
        const sendRuntimeMessage = vi.fn().mockResolvedValue(undefined);
        const queryTabs = vi.fn().mockResolvedValue([{id: 1}, {}, {id: 2}]);
        const sendTabMessage = vi.fn()
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new Error('tab closed'));
        const warn = vi.fn();
        const dispose = installConfigStorageBroadcast(harness.storage, {
            sendRuntimeMessage,
            queryTabs,
            sendTabMessage,
            warn,
        });

        expect(harness.storage.watch).toHaveBeenCalledTimes(CONFIG_INDEXED_DB_KEYS.length);
        harness.watchers.get('local:credentials')?.({token: {openai: 'never-broadcast-value'}});
        await vi.waitFor(() => expect(sendRuntimeMessage).toHaveBeenCalledWith({
            type: CONFIG_STORAGE_CHANGED_MESSAGE,
            key: 'local:credentials',
        }));
        expect(queryTabs).not.toHaveBeenCalled();
        expect(JSON.stringify(sendRuntimeMessage.mock.calls)).not.toContain('never-broadcast-value');

        harness.watchers.get('local:config')?.({on: false});
        await vi.waitFor(() => expect(sendTabMessage).toHaveBeenCalledTimes(2));
        expect(sendTabMessage).toHaveBeenCalledWith(1, {
            type: CONFIG_STORAGE_CHANGED_MESSAGE,
            key: 'local:config',
        });
        expect(warn).not.toHaveBeenCalled();

        // 只有计数与幂等日志变化时仍通知扩展页，但不再扇出到网页。
        const runtimeCalls = sendRuntimeMessage.mock.calls.length;
        harness.watchers.get('local:config')?.({on: false, count: 9, __fluentCountOperations: [{id: 'count-1'}]});
        expect(sendRuntimeMessage).toHaveBeenCalledTimes(runtimeCalls + 1);
        harness.watchers.get('local:config')?.(null);
        await vi.waitFor(() => expect(queryTabs).toHaveBeenCalledTimes(2));
        expect(queryTabs).toHaveBeenCalledTimes(2);

        dispose();
        expect([...harness.unsubscribers.values()].every(unsubscribe => unsubscribe.mock.calls.length === 1)).toBe(true);
    });

    it('忽略没有接收端的空广播，但记录 runtime 与 tabs 查询故障', async () => {
        const noReceiver = createStorageWatchHarness();
        const noReceiverWarn = vi.fn();
        installConfigStorageBroadcast(noReceiver.storage, {
            sendRuntimeMessage: vi.fn().mockRejectedValue(new Error('Receiving end does not exist')),
            queryTabs: vi.fn().mockResolvedValue([]),
            sendTabMessage: vi.fn(),
            warn: noReceiverWarn,
        });
        noReceiver.watchers.get('local:configHistory')?.({entries: []});
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(noReceiverWarn).not.toHaveBeenCalled();

        const failed = createStorageWatchHarness();
        const warn = vi.fn();
        installConfigStorageBroadcast(failed.storage, {
            sendRuntimeMessage: vi.fn().mockRejectedValue(new Error('runtime failed')),
            queryTabs: vi.fn().mockRejectedValue(new Error('tabs failed')),
            sendTabMessage: vi.fn(),
            warn,
        });
        failed.watchers.get('local:config')?.({on: true});
        await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(2));
        expect(warn.mock.calls.map(call => call[0])).toEqual([
            '[FluentRead] 扩展配置变化广播失败',
            '[FluentRead] 网页配置变化广播失败',
        ]);
    });

    it('按字段序无关轻量指纹去重、尾沿合并连续配置广播、透传 revision 并短路相同凭据', async () => {
        vi.useFakeTimers();
        try {
            const harness = createStorageWatchHarness();
            const sendRuntimeMessage = vi.fn().mockResolvedValue(undefined);
            const broadcastTabMessage = vi.fn().mockResolvedValue(undefined);
            const dispose = installConfigStorageBroadcast(harness.storage, {
                sendRuntimeMessage,
                broadcastTabMessage,
                queryTabs: vi.fn().mockResolvedValue([]),
                sendTabMessage: vi.fn().mockResolvedValue(undefined),
                warn: vi.fn(),
            });

            // 连续 3 次配置变化 -> 尾沿合并为 1 次网页广播（仅含 type/key），extension runtime 消息透传最新 revision
            harness.watchers.get('local:config')?.({a: 1, b: {x: 1, y: 2}, __fluentConfigRevision: 2});
            harness.watchers.get('local:config')?.({a: 1, b: {x: 1, y: 3}, __fluentConfigRevision: 3});
            harness.watchers.get('local:config')?.({b: {y: 3, x: 1}, a: 1, count: 99, __fluentConfigRevision: 3});
            expect(sendRuntimeMessage).toHaveBeenLastCalledWith({
                type: CONFIG_STORAGE_CHANGED_MESSAGE,
                key: 'local:config',
                revision: 3,
            });
            expect(broadcastTabMessage).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(100);
            expect(broadcastTabMessage).toHaveBeenCalledTimes(1);
            expect(broadcastTabMessage).toHaveBeenCalledWith(
                {type: CONFIG_STORAGE_CHANGED_MESSAGE, key: 'local:config', revision: 3},
                expect.any(AbortSignal),
            );

            // 键序变化且仅忽略 count / __fluentCountOperations -> 不再次广播
            harness.watchers.get('local:config')?.({
                __fluentConfigRevision: 3,
                __fluentCountOperations: [{id: 'c1'}],
                count: 100,
                b: {x: 1, y: 3},
                a: 1,
            });
            await vi.advanceTimersByTimeAsync(200);
            expect(broadcastTabMessage).toHaveBeenCalledTimes(1);

            // 凭据值完全相同时短路不向网页广播
            harness.watchers.get('local:credentials')?.({token: {openai: 'sk-same'}}, {token: {openai: 'sk-same'}});
            await vi.advanceTimersByTimeAsync(200);
            expect(broadcastTabMessage).toHaveBeenCalledTimes(1);

            // 模型/轮换等缓存敏感变更立即广播，不等待尾沿合并窗口
            harness.watchers.get('local:config')?.({b: {y: 3, x: 1}, a: 1, apiKeyRotationEnabled: {openai: true}, __fluentConfigRevision: 4});
            expect(broadcastTabMessage).toHaveBeenCalledTimes(2);

            // dispose() 清理未触发的合并定时器
            harness.watchers.get('local:config')?.({a: 2, apiKeyRotationEnabled: {openai: true}, __fluentConfigRevision: 5});
            dispose();
            await vi.advanceTimersByTimeAsync(200);
            expect(broadcastTabMessage).toHaveBeenCalledTimes(2);
        } finally {
            vi.useRealTimers();
        }
    });

    it('忽略配置中的非 JSON 值分支，并在 runtime 广播期间同步 dispose 时跳过网页扇出', async () => {
        const harness = createStorageWatchHarness();
        const broadcastTabMessage = vi.fn().mockResolvedValue(undefined);
        let dispose!: () => void;
        let shouldDisposeOnRuntime = false;
        dispose = installConfigStorageBroadcast(harness.storage, {
            sendRuntimeMessage: vi.fn(() => {
                if (shouldDisposeOnRuntime) dispose();
                return Promise.resolve(undefined);
            }),
            broadcastTabMessage,
            queryTabs: vi.fn().mockResolvedValue([]),
            sendTabMessage: vi.fn().mockResolvedValue(undefined),
            warn: vi.fn(),
        });

        // 包含 function / symbol / array 属性时 hashConfigValue 覆盖数组及跳过未知 kind 分支
        harness.watchers.get('local:config')?.({service: 'openai', tags: ['a', 'b'], fn: () => undefined, sym: Symbol('s'), __fluentConfigRevision: 1});
        // 触发 modelCriticalChanged（同时有待定合并定时器）并在 sendRuntimeMessage 中同步 dispose，flushTabMessage 必须直接返回
        shouldDisposeOnRuntime = true;
        harness.watchers.get('local:config')?.({service: 'anthropic', __fluentConfigRevision: 2});
        expect(broadcastTabMessage).not.toHaveBeenCalled();

        // 覆盖 modelCriticalChanged 清除待定定时器并立即广播 + local:credentials 实际变更广播
        const h2 = createStorageWatchHarness();
        const b2 = vi.fn().mockResolvedValue(undefined);
        installConfigStorageBroadcast(h2.storage, {
            sendRuntimeMessage: vi.fn().mockResolvedValue(undefined),
            broadcastTabMessage: b2,
            queryTabs: vi.fn().mockResolvedValue([]),
            sendTabMessage: vi.fn().mockResolvedValue(undefined),
            warn: vi.fn(),
        });
        h2.watchers.get('local:config')?.({service: 'openai', note: 'first', __fluentConfigRevision: 1});
        h2.watchers.get('local:config')?.({service: 'openai', note: 'second', __fluentConfigRevision: 2});
        h2.watchers.get('local:config')?.({service: 'anthropic', note: 'second', __fluentConfigRevision: 3});
        expect(b2).toHaveBeenCalledTimes(1);
        // 覆盖 configStorageBroadcast.ts:191,196,201,203 — 凭据影响当前 openai 模型缓存键时广播无值失效事件
        const {config: sharedConfig} = await import('@/src/services/config/store');
        const originalService = sharedConfig.service;
        sharedConfig.service = 'openai';
        try {
            h2.watchers.get('local:credentials')?.({token: {openai: 'sk-new'}}, null);
            expect(b2).toHaveBeenCalledTimes(2);
            expect(b2).toHaveBeenLastCalledWith(
                {type: 'fluentReadReadingModelInputsChanged'},
                expect.any(AbortSignal),
            );
            // 清空/删除凭据记录（value 为 null）与 store 的空凭据语义一致
            h2.watchers.get('local:credentials')?.(null, {token: {openai: 'sk-new'}});
            expect(b2).toHaveBeenCalledTimes(3);
        } finally {
            sharedConfig.service = originalService;
        }
    });
});
