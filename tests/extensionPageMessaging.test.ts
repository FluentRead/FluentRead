import {describe, expect, it, vi} from 'vitest';
import {createExtensionPageRuntime, installExtensionPageMessageListener, type ExtensionPageMessageTarget} from '@/src/platform/offscreen/extensionPageMessaging';

const senderUrl = 'safari-web-extension://fixture/offscreen.html';
const nativeRuntime = {id: 'fixture'};
const runtimeFor = (getTarget: () => ExtensionPageMessageTarget | undefined) => createExtensionPageRuntime(() => nativeRuntime, getTarget, () => senderUrl);

describe('Safari 同源扩展页面消息', () => {
    it('只移除所属接收端，旧页面退出不会删除替换后的接收端', () => {
        const target: ExtensionPageMessageTarget = {};
        const first = installExtensionPageMessageListener(target, () => undefined);
        const listener = vi.fn();
        const second = installExtensionPageMessageListener(target, listener);
        first();
        expect(target.__fluentReadExtensionPageMessage).toBe(listener);
        second();
        expect(target.__fluentReadExtensionPageMessage).toBeUndefined();
        second();
    });

    it('传递真实来源，保留异步 callback 回复并丢弃重复回复', async () => {
        const target: ExtensionPageMessageTarget = {};
        const listener = vi.fn((_message, _sender, reply) => {
            queueMicrotask(() => {reply({success: true}); reply({success: false});});
            return true;
        });
        installExtensionPageMessageListener(target, listener);
        const runtime = runtimeFor(() => target);
        const callback = vi.fn();
        runtime.sendMessage({type: 'FLUENT_READ_OFFSCREEN_READY'}, callback);
        expect(callback).not.toHaveBeenCalled();
        await Promise.resolve();
        expect(callback).toHaveBeenCalledExactlyOnceWith({success: true});
        expect(listener.mock.calls[0][1]).toEqual({id: 'fixture', url: senderUrl});
        expect(runtime.lastError).toBeUndefined();
    });

    it('适配后台 Promise 回复，并保持 callback 在返回值之前完成的结果', async () => {
        const target: ExtensionPageMessageTarget = {};
        const runtime = runtimeFor(() => target);
        installExtensionPageMessageListener(target, async () => ({success: true}));
        await expect(new Promise(resolve => runtime.sendMessage({}, resolve))).resolves.toEqual({success: true});
        installExtensionPageMessageListener(target, (_message, _sender, reply) => {reply('callback'); return Promise.resolve('promise');});
        const callback = vi.fn();
        runtime.sendMessage({}, callback);
        await Promise.resolve();
        expect(callback).toHaveBeenCalledExactlyOnceWith('callback');
        for (const value of [undefined, false]) {
            installExtensionPageMessageListener(target, () => value);
            await expect(new Promise(resolve => runtime.sendMessage({}, resolve))).resolves.toBeUndefined();
        }
    });

    it('缺失、尚未安装或跨源接收端按原 client 的缺失接收端契约失败，随后可重试', () => {
        const target: ExtensionPageMessageTarget = {};
        for (const getTarget of [() => undefined, () => target, () => {throw new Error('Blocked cross-origin Window access');}]) {
            const runtime = runtimeFor(getTarget);
            runtime.sendMessage({}, response => {
                expect(response).toBeUndefined();
                expect(runtime.lastError?.message).toMatch(/Receiving end does not exist|cross-origin Window/u);
            });
            expect(runtime.lastError).toBeUndefined();
        }
        const runtime = runtimeFor(() => target);
        installExtensionPageMessageListener(target, (_message, _sender, reply) => {reply('ready');});
        runtime.sendMessage({}, response => expect(response).toBe('ready'));
    });

    it('把同步抛错和 Promise 拒绝传给当前 callback，嵌套失败后恢复外层 lastError', async () => {
        const target: ExtensionPageMessageTarget = {};
        const runtime = runtimeFor(() => target);
        installExtensionPageMessageListener(target, () => {throw new Error('outer');});
        runtime.sendMessage({}, () => {
            expect(runtime.lastError?.message).toBe('outer');
            installExtensionPageMessageListener(target, () => {throw 'inner';});
            runtime.sendMessage({}, () => expect(runtime.lastError?.message).toBe('inner'));
            expect(runtime.lastError?.message).toBe('outer');
        });
        expect(runtime.lastError).toBeUndefined();
        installExtensionPageMessageListener(target, () => Promise.reject('rejected'));
        await new Promise<void>(resolve => runtime.sendMessage({}, () => {expect(runtime.lastError?.message).toBe('rejected'); resolve();}));
        expect(runtime.lastError).toBeUndefined();
    });

    it('在 iframe pagehide / unload / dispose 时立即按 message port closed 拒绝挂起请求并清理监听', () => {
        const makeTarget = (withRemove = true) => {
            const listeners = new Map<string, Set<() => void>>();
            const target: ExtensionPageMessageTarget = {
                addEventListener: vi.fn((type, listener) => {
                    let set = listeners.get(type);
                    if (!set) { set = new Set(); listeners.set(type, set); }
                    set.add(listener);
                }),
                ...(withRemove ? {
                    removeEventListener: vi.fn((type, listener) => {
                        listeners.get(type)?.delete(listener);
                    }),
                } : {}),
            };
            const fire = (type: string) => {
                for (const listener of [...(listeners.get(type) ?? [])]) listener();
            };
            return {target, listeners, fire};
        };

        // 1. 两个并发请求共享一次监听；首个完成不拆监听，全部完成后拆监听
        const t1 = makeTarget();
        installExtensionPageMessageListener(t1.target, (_msg, _sender, reply) => {
            void _msg;
            if ((_msg as {id: number}).id === 1) queueMicrotask(() => reply('one'));
            return true;
        });
        const r1 = runtimeFor(() => t1.target);
        const cb1 = vi.fn();
        const cb2 = vi.fn();
        let err2 = '';
        r1.sendMessage({id: 1}, cb1);
        r1.sendMessage({id: 2}, () => { err2 = r1.lastError?.message ?? ''; cb2(); });
        expect(t1.listeners.get('pagehide')?.size).toBe(1);
        expect(t1.listeners.get('unload')?.size).toBe(1);
        t1.fire('pagehide');
        expect(err2).toContain('message port closed before a response was received');
        expect(cb2).toHaveBeenCalledOnce();
        expect(t1.listeners.get('pagehide')?.size).toBe(0);
        expect(t1.listeners.get('unload')?.size).toBe(0);
        expect(r1.lastError).toBeUndefined();

        // 2. unload 同样触发快速失败并清理监听
        const t2 = makeTarget();
        installExtensionPageMessageListener(t2.target, () => true);
        const r2 = runtimeFor(() => t2.target);
        let unloadErr = '';
        r2.sendMessage({}, () => { unloadErr = r2.lastError?.message ?? ''; });
        t2.fire('unload');
        expect(unloadErr).toContain('message port closed before a response was received');

        // 3. 显式 dispose() 拒绝无 addEventListener 的普通目标与缺少 removeEventListener 的目标
        const plainTarget: ExtensionPageMessageTarget = {};
        const noRemove = makeTarget(false);
        installExtensionPageMessageListener(plainTarget, () => true);
        installExtensionPageMessageListener(noRemove.target, () => true);
        let activeTarget: ExtensionPageMessageTarget = plainTarget;
        const r3 = runtimeFor(() => activeTarget);
        let plainErr = '';
        let noRemoveErr = '';
        r3.sendMessage({}, () => { plainErr = r3.lastError?.message ?? ''; });
        activeTarget = noRemove.target;
        r3.sendMessage({}, () => { noRemoveErr = r3.lastError?.message ?? ''; });
        r3.dispose();
        expect(plainErr).toContain('message port closed before a response was received');
        expect(noRemoveErr).toContain('message port closed before a response was received');

        // 4. 重复 reply 在 bucket 已被移除后安全忽略，正常结算时也能拆除监听
        const t4 = makeTarget();
        let capturedReply!: (response: unknown) => void;
        installExtensionPageMessageListener(t4.target, (_m, _s, reply) => {
            capturedReply = reply;
            return true;
        });
        const r4 = runtimeFor(() => t4.target);
        const cb4 = vi.fn();
        r4.sendMessage({}, cb4);
        const savedCb = capturedReply;
        t4.fire('pagehide');
        savedCb('late');
        expect(cb4).toHaveBeenCalledOnce();
        const t5 = makeTarget();
        let settle5!: (response: unknown) => void;
        let settle6!: (response: unknown) => void;
        installExtensionPageMessageListener(t5.target, (m, _s, reply) => {
            if ((m as {id: number}).id === 5) settle5 = reply; else settle6 = reply;
            return true;
        });
        const r5 = runtimeFor(() => t5.target);
        r5.sendMessage({id: 5}, () => undefined);
        r5.sendMessage({id: 6}, () => undefined);
        settle5('ok5');
        expect(t5.listeners.get('pagehide')?.size).toBe(1);
        settle6('ok6');
        expect(t5.listeners.get('pagehide')?.size).toBe(0);
    });
});
