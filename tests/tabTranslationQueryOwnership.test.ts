/**
 * @file tests/tabTranslationQueryOwnership.test.ts
 * 文件职责：验证后台共享真值读取不会让旧文档、旧请求或失败回复覆盖新状态。
 * 主要内容：真实状态仓库和两个独立读取器共享查询归属，覆盖导航、关闭、权威消息、乱序、缓存与安全回退。
 * 模块边界：仅受控浏览器消息端口，不调用实际内容脚本或翻译服务。
 */
import {afterEach, describe, expect, it, vi} from 'vitest';
import {createTabTranslationStateReader, registerTabNavigationObserver} from '@/src/app/background/tabTranslationQuery';
import {TabTranslationStateStore} from '@/src/app/background/tabTranslationState';
function deferred() {let resolve!: (value: unknown) => void, reject!: (error: unknown) => void;const promise = new Promise((yes, no) => {resolve = yes;reject = no;});return {promise,resolve,reject};}
function event() {const listeners: Function[] = [];return {addListener: vi.fn((fn: Function) => {listeners.push(fn);}), emit: (...args: unknown[]) => listeners.forEach(fn => fn(...args)), listeners};}
function setup() {const store = new TabTranslationStateStore(), sendMessage = vi.fn(), onUpdated = event(), onRemoved = event();vi.stubGlobal('browser',{tabs:{sendMessage, onUpdated, onRemoved}});return {store,sendMessage,onUpdated,onRemoved,read:createTabTranslationStateReader(store)};}
const reply = {status:'success',isTranslated:true,isSiteDisabled:false,toolbarStatus:'translated'};
afterEach(() => vi.unstubAllGlobals());
describe('共享标签页真值查询归属', () => {
    it.each(['reset','delete','translated','site','set'])('%s 使旧文档回复失效且不复活缓存', async mode => {
        const {store,sendMessage,read} = setup(), pending = deferred();sendMessage.mockReturnValue(pending.promise);const old = read(9);
        if(mode==='reset') store.reset(9);if(mode==='delete') store.delete(9);if(mode==='translated') store.setTranslated(9,false,'idle');if(mode==='site') store.setSiteDisabled(9,true);if(mode==='set') store.set(9,{isTranslated:false,isSiteDisabled:false});
        const expected = store.get(9), complete = store.hasCompleteState(9);pending.resolve(reply);expect(await old).toEqual(expected);expect(store.get(9)).toEqual(expected);expect(store.hasCompleteState(9)).toBe(complete);
    });
    it('不同消费者共享查询次序，较早成功回复不能覆盖较新真值', async () => {
        const {store,sendMessage,read} = setup(), pending = deferred();sendMessage.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({...reply,isTranslated:false,toolbarStatus:'idle'});
        const old = read(9);await createTabTranslationStateReader(store)(9);pending.resolve(reply);expect((await old).isTranslated).toBe(false);expect(store.get(9).isTranslated).toBe(false);
    });
    it('旧回复先到而新查询仍在等待时，消费者等待最新真值，不提前返回默认态', async () => {
        const {store,sendMessage,read} = setup(), first = deferred(), second = deferred();sendMessage.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
        let finished = false;const old = read(9).then(value => {finished=true;return value;});const latest = createTabTranslationStateReader(store)(9);
        first.resolve({...reply,isTranslated:false,toolbarStatus:'idle'});for(let i=0;i<20;i++) await Promise.resolve();const finishedBeforeLatest = finished;
        second.resolve(reply);expect(await old).toEqual(await latest);expect(finishedBeforeLatest).toBe(false);expect(store.get(9).isTranslated).toBe(true);
    });
    it('旧失败回复不为已关闭标签页写入默认缓存', async () => {
        const {store,sendMessage,read} = setup(), pending = deferred();sendMessage.mockReturnValueOnce(pending.promise);const old = read(9);store.delete(9);pending.reject(new Error('old document gone'));await old;expect(store.hasCompleteState(9)).toBe(false);
    });
    it('完整缓存不查询，强制回源规范化真实状态，当前失败保留安全缓存', async () => {
        const {store,sendMessage,read} = setup();store.set(9,{isTranslated:false,isSiteDisabled:false});await read(9);expect(sendMessage).not.toHaveBeenCalled();
        sendMessage.mockResolvedValueOnce(reply);expect((await read(9,true)).toolbarStatus).toBe('translated');sendMessage.mockRejectedValueOnce(new Error('unavailable'));expect((await read(9,true)).isTranslated).toBe(true);
        sendMessage.mockResolvedValueOnce(undefined);expect(await read(10)).toEqual({isTranslated:false,isSiteDisabled:false});expect(store.hasCompleteState(10)).toBe(true);
        sendMessage.mockResolvedValueOnce({status:'success',isTranslated:1,isSiteDisabled:'false'});expect(await read(11)).toMatchObject({isTranslated:false,isSiteDisabled:false,toolbarStatus:'idle'});
    });
    it('按 joinKey 合并同事件在途回源，不同事件键或失效后重新发起查询', async () => {
        const {store,sendMessage,read} = setup();
        const secondReader = createTabTranslationStateReader(store);
        const loading = deferred();
        sendMessage.mockReturnValueOnce(loading.promise);
        const first = read(9, {force: true, joinKey: 'loading', probeLoading: true});
        const joined = secondReader(9, {force: true, joinKey: 'loading', probeLoading: true});
        expect(joined).toBe(first);
        await Promise.resolve();
        expect(sendMessage).toHaveBeenCalledTimes(1);
        // 不同事件键不合并，发起新查询。
        const complete = deferred();
        sendMessage.mockReturnValueOnce(complete.promise);
        const next = secondReader(9, {force: true, joinKey: 'complete'});
        expect(next).not.toBe(first);
        loading.resolve(reply);
        complete.resolve({...reply, isTranslated: false, toolbarStatus: 'idle'});
        expect(await next).toMatchObject({isTranslated: false, toolbarStatus: 'idle'});
        expect(await first).toMatchObject({isTranslated: false, toolbarStatus: 'idle'});
        // 无 joinKey 与已有在途查询不合并，命中完整缓存直接返回。
        expect(await read(9, {force: false})).toMatchObject({isTranslated: false});
        expect(sendMessage).toHaveBeenCalledTimes(2);
    });
    it('loading 探活在顶层失联或 documentToken 变更时触发真实重载重置，相同 token 保留文档身份', async () => {
        const {store,sendMessage,read} = setup();
        const resets: Array<[number, boolean]> = [];
        registerTabNavigationObserver(store, {onReset: (tabId, fromProbe) => resets.push([tabId, fromProbe])});
        const initialDoc = store.captureDocument(9);
        sendMessage.mockResolvedValueOnce({...reply, documentToken: 'doc-1'});
        expect(await read(9, {force: true, joinKey: 'loading', probeLoading: true})).toMatchObject({isTranslated: true});
        expect(initialDoc()).toBe(true);
        expect(resets).toEqual([]);
        // 子 frame loading 探活命中同一个 documentToken：不重置状态与文档身份。
        sendMessage.mockResolvedValueOnce({...reply, documentToken: 'doc-1'});
        expect(await read(9, {force: true, joinKey: 'loading', probeLoading: true})).toMatchObject({isTranslated: true});
        expect(initialDoc()).toBe(true);
        expect(resets).toEqual([]);
        // 新文档快速就绪返回不同 documentToken：触发探活重置并记录新状态。
        sendMessage.mockResolvedValueOnce({status: 'success', documentToken: 'doc-2', isTranslated: false, isSiteDisabled: false, toolbarStatus: 'idle'});
        expect(await read(9, {force: true, joinKey: 'loading', probeLoading: true})).toMatchObject({isTranslated: false});
        expect(initialDoc()).toBe(false);
        expect(resets).toEqual([[9, true]]);
        // 再次翻译后，F5 顶层卸载导致 probeLoading 失败：重置为默认态并通知观察者。
        store.set(9, {isTranslated: true, isSiteDisabled: false, toolbarStatus: 'translated'});
        const translatedDoc = store.captureDocument(9);
        sendMessage.mockRejectedValueOnce(new Error('document unloaded'));
        expect(await read(9, {force: true, joinKey: 'loading', probeLoading: true})).toEqual({isTranslated: false, isSiteDisabled: false});
        expect(translatedDoc()).toBe(false);
        expect(resets).toEqual([[9, true], [9, true]]);
    });
    it('共享导航分发器只挂一次监听，按顶层 URL 变化区分真实导航、子 frame 加载、锚点与关闭', () => {
        const {store,onUpdated,onRemoved} = setup();
        const events: string[] = [];
        registerTabNavigationObserver(store, {
            onReset: (tabId, fromProbe) => events.push(`reset:${tabId}:${fromProbe}`),
            onUpdate: ({kind, tabId}) => events.push(`update:${kind}:${tabId}`),
            onRemoved: tabId => events.push(`removed:${tabId}`),
        });
        // 第二个观察者仅提供部分钩子，共享同一个底层浏览器监听器。
        registerTabNavigationObserver(store, {});
        expect(onUpdated.addListener).toHaveBeenCalledTimes(1);
        expect(onRemoved.addListener).toHaveBeenCalledTimes(1);
        store.set(9, {isTranslated: true, isSiteDisabled: false, toolbarStatus: 'translated'});
        // 建立当前文档 URL 基线（complete 带 tab.url）。
        onUpdated.emit(9, {status: 'complete'}, {url: 'https://example.com/article#intro'});
        // 同 URL 子 frame loading（无 changeInfo.url，tab.url 同文档）：不重置，仅发 loading。
        onUpdated.emit(9, {status: 'loading'}, {url: 'https://example.com/article#intro'});
        // 同文档锚点 loading（changeInfo.url 仅 #hash 变化）：不重置，仅发 loading。
        onUpdated.emit(9, {status: 'loading', url: 'https://example.com/article#section-2'});
        // 空字符串 URL 与无关属性变更被安全忽略。
        onUpdated.emit(9, {status: 'loading', url: ''});
        onUpdated.emit(9, {title: 'Updated title'});
        expect(store.get(9).isTranslated).toBe(true);
        // 仅 url 变化（如 History API）：发射 url 事件，不清空译文状态。
        onUpdated.emit(9, {url: 'https://example.com/article#section-3'});
        expect(store.get(9).isTranslated).toBe(true);
        // 无 changeInfo.url 但 tab.url 顶层文档变化：触发真实 navigation 重置。
        onUpdated.emit(9, {status: 'loading'}, {url: 'https://example.com/next'});
        expect(store.get(9).isTranslated).toBe(false);
        // changeInfo.url 明确变更：再次触发真实 navigation 重置。
        store.set(9, {isTranslated: true, isSiteDisabled: false, toolbarStatus: 'translated'});
        onUpdated.emit(9, {status: 'loading', url: 'https://example.com/third'});
        expect(store.get(9).isTranslated).toBe(false);
        // 首次出现的新标签带 changeInfo.url 的 loading：触发真实 navigation 重置。
        store.set(10, {isTranslated: true, isSiteDisabled: false, toolbarStatus: 'translated'});
        onUpdated.emit(10, {status: 'loading', url: 'https://example.com/new'});
        expect(store.get(10).isTranslated).toBe(false);
        // 关闭标签页清理共享缓存与文档记录。
        onRemoved.emit(9);
        expect(store.hasCompleteState(9)).toBe(false);
        expect(events).toEqual([
            'update:complete:9',
            'update:loading:9',
            'update:loading:9',
            'update:loading:9',
            'update:url:9',
            'reset:9:false',
            'update:navigation:9',
            'reset:9:false',
            'update:navigation:9',
            'reset:10:false',
            'update:navigation:10',
            'removed:9',
        ]);
    });
});
