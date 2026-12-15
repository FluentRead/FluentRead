import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {TabTranslationStateStore} from '@/src/app/background/tabTranslationState';
import {createConfigMutationCoordinator} from '@/src/app/background/handlers/configPersistence';
import {toolbarActionChineseMessages, toolbarActionMessages} from '@/src/core/i18n/messages/toolbarAction';
import {UI_LANGUAGE_OPTIONS} from '@/src/core/i18n';
import {registerAllUiLanguageBundles} from './helpers/uiLanguageBundles';
const env = vi.hoisted(() => ({config: {} as Record<string, any>, listeners: [] as Array<() => void>,
    ready: Promise.resolve(), feedback: vi.fn(), patch: vi.fn(), ensureBundle: vi.fn(), capabilities: {browser: 'chrome'}}));
vi.mock('@/src/services/config/store', () => ({config: env.config,
    configReady: {then: (fn: () => void) => env.ready.then(fn)},
    subscribeConfig: (fn: () => void) => {env.listeners.push(fn);}, requestConfigPatch: env.patch}));
vi.mock('@/src/app/background/contextMenuFeedback', () => ({reportContextMenuFailure: env.feedback}));
vi.mock('@/src/platform/i18n/uiLanguageBundles', () => ({ensureUiLanguageBundle: env.ensureBundle}));
vi.mock('@/src/platform/browser/capabilities', () => ({browserCapabilities: env.capabilities}));
import {installToolbarActionRuntime, openToolbarQuickPanel} from '@/src/app/background/toolbarActionRuntime';
import {installDefaultServiceShortcut} from '@/src/app/background/defaultServiceShortcut';
registerAllUiLanguageBundles();
function event() {const listeners: Function[] = [];return {addListener: (fn: Function) => listeners.push(fn), emit: (...args: unknown[]) => listeners.forEach(fn => fn(...args)), listeners};}
function deferred<T>() {let resolve!: (value: T) => void;const promise = new Promise<T>(yes => {resolve = yes;});return {promise, resolve};}
async function settle() {for (let i = 0; i < 100; i++) await Promise.resolve();}
function change(values: Record<string, unknown>) {Object.assign(env.config, values);for (const listener of env.listeners) listener();}
let api: any, action: any, states: TabTranslationStateStore, pageStates: Map<number, boolean>;
beforeEach(() => {
    env.listeners.length = 0;env.ready = Promise.resolve();env.feedback.mockReset();env.capabilities.browser = 'chrome';
    env.patch.mockReset().mockImplementation(async fields => change(fields));
    env.ensureBundle.mockReset().mockResolvedValue(true);
    for (const key of Object.keys(env.config)) delete env.config[key];
    Object.assign(env.config, {on: true, toolbarClickAction: 'translate', uiLanguage: 'zh-CN', disabledExtensionDomains: []});
    states = new TabTranslationStateStore();pageStates = new Map();
    action = {setPopup: vi.fn().mockResolvedValue(undefined), onClicked: event()};
    api = {action, runtime: {getManifest: vi.fn(() => ({action: {default_popup: 'popup.html'}})),
        getURL: (path: string) => `chrome-extension://fixture${path}`}, tabs: {
        create: vi.fn().mockResolvedValue({id: 100}), onUpdated: event(), onRemoved: event(),
        sendMessage: vi.fn(async (id: number, message: {type: string; action?: string}) => {
            if (message.type === 'getFullPageTranslationState') return {status: 'success', isTranslated: pageStates.get(id) === true};
            pageStates.set(id, message.action === 'fullPage');return {status: 'success', isTranslated: pageStates.get(id)};
        }),
    }};
    // 共享仓库的导航失效由 registerTabNavigationObserver 统一拥有。
    vi.stubGlobal('browser', api);
});
afterEach(() => {vi.useRealTimers();vi.unstubAllGlobals();vi.restoreAllMocks();});
const click = (id: unknown = 9, url = 'https://example.com/article') => action.onClicked.emit({id, url});
const commands = () => api.tabs.sendMessage.mock.calls.filter(([, message]: any[]) => message.type === 'contextMenuTranslate');
describe('favorite translation service command (#1316)', () => {
    function install() {
        const tab = {id: 9, url: 'https://example.com/article'};
        api.commands = {onCommand: event()};
        api.tabs.query = vi.fn(async () => [tab]);
        installDefaultServiceShortcut(states, createConfigMutationCoordinator());
        return {tab, press: (target?: typeof tab) => api.commands.onCommand.emit('cycle-favorite-translation-services', target)};
    }

    it('serially cycles available favorites, marks the selected service, and preserves a dedicated hover service', async () => {
        change({favoriteServices: ['openai', 'freeTranslation', 'myMemory', 'google'],
            disabledTranslationServices: ['myMemory'], hoverTranslationService: 'microsoft', display: 1, service: 'freeTranslation'});
        const {press, tab} = install();
        api.commands.onCommand.emit('a-different-command', tab);
        press(tab); press(tab);
        await settle();
        expect(env.patch.mock.calls).toEqual([[{service: 'google'}], [{service: 'freeTranslation'}]]);
        expect(api.tabs.sendMessage.mock.calls.map(([id, message, target]: any[]) => [id, message.selectedIndex, message.choices.length, target.frameId]))
            .toEqual([[9, 1, 2, 0], [9, 0, 2, 0]]);
        expect(env.config.hoverTranslationService).toBe('microsoft');
        expect(commands()).toEqual([]);
    });

    it.each([
        {members: [], eligible: false},
        {members: ['microsoft'], eligible: false},
        {members: ['openai'], eligible: false},
        {members: ['microsoft', 'openai', 'myMemory'], eligible: true},
    ])('cycles a composite with members $members only when it has an eligible member', async ({members, eligible}) => {
        const id = 'composite:fixture';
        change({favoriteServices: ['freeTranslation', id], service: 'freeTranslation', display: 1,
            disabledTranslationServices: ['microsoft'],
            compositeTranslationProviders: [{id, name: 'Test composite', services: members, strategy: 'sequential', timeoutMs: 12000}]});
        const {press, tab} = install();
        press(tab);
        await settle();
        expect(env.patch.mock.calls).toEqual(eligible ? [[{service: id}]] : []);
        expect(api.tabs.sendMessage.mock.calls.map(([, message]: any[]) => [message.selectedIndex, message.choices.length]))
            .toEqual(eligible ? [[1, 2]] : [[0, 1]]);
    });

    it('does not change config on disabled sites, invalidated documents, or with no eligible services', async () => {
        change({favoriteServices: ['google'], disabledTranslationServices: [], disabledExtensionDomains: ['example.com'], display: 0});
        const {press, tab} = install();
        press(tab); await settle(); expect(api.tabs.sendMessage).not.toHaveBeenCalled();
        change({disabledExtensionDomains: []});
        press(tab); states.reset(tab.id); await settle(); expect(api.tabs.sendMessage).not.toHaveBeenCalled();
        press(); await settle();
        expect(api.tabs.query).toHaveBeenCalledOnce();
        expect(env.patch).not.toHaveBeenCalled();
        expect(api.tabs.sendMessage).toHaveBeenCalledExactlyOnceWith(9,
            {type: 'defaultServiceShortcutNotice', choices: [], selectedIndex: -1}, {frameId: 0});
    });

    it('keeps one selected favorite and skips tabs without a live webpage or a query result', async () => {
        change({favoriteServices: ['freeTranslation'], disabledTranslationServices: [], display: 1, service: 'freeTranslation'});
        const {press, tab} = install();
        press({...tab, url: 'about:blank'});
        press({...tab, id: -1});
        api.tabs.query.mockRejectedValueOnce(new Error('No browser window'));
        press();
        await settle();
        expect(api.tabs.sendMessage).not.toHaveBeenCalled();

        // file:// 本地页面与 http(s) 一致支持常用服务快捷键循环（#1532 + #1396）
        press({...tab, url: 'file:///Users/dev/docs/index.html'});
        await settle();
        expect(api.tabs.sendMessage).toHaveBeenCalledExactlyOnceWith(9,
            {type: 'defaultServiceShortcutNotice', choices: ['免费翻译服务组合'], selectedIndex: 0}, {frameId: 0});
        api.tabs.sendMessage.mockClear();
        expect(api.tabs.sendMessage).not.toHaveBeenCalled();
        api.tabs.sendMessage.mockRejectedValueOnce(new Error('No receiving content script'));
        press(tab);
        await settle();
        expect(env.patch).not.toHaveBeenCalled();
        expect(api.tabs.sendMessage).toHaveBeenCalledOnce();
    });

    it('reports a failed settings write and accepts the next command', async () => {
        change({favoriteServices: ['freeTranslation'], disabledTranslationServices: [], service: 'microsoft', display: 1});
        const {press, tab} = install();
        const error = new Error('Storage write failed');
        const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        env.patch.mockRejectedValueOnce(error);
        press(tab);
        await settle();
        expect(log).toHaveBeenCalledExactlyOnceWith('[FluentRead] 常用翻译服务快捷键切换失败', error);
        expect(api.tabs.sendMessage.mock.calls[0][1]).toEqual(
            {type: 'defaultServiceShortcutNotice', choices: [], selectedIndex: -1, failed: true});
        press(tab);
        await settle();
        expect(env.config.service).toBe('freeTranslation');
    });
});
describe('工具栏一键翻译', () => {
    it('opens the translation window from its browser shortcut and releases a failed opening', async () => {
        const command = event();
        api.commands = {onCommand: command};
        const opening = deferred<void>();
        api.windows = {create: vi.fn().mockReturnValueOnce(opening.promise)};
        api.runtime.getManifest.mockReturnValue({commands: {'open-translation-window': {description: 'Open translation window'}}});
        delete api.action;
        const error = new Error('native window failed');
        api.windows.create.mockRejectedValueOnce(error);
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        installToolbarActionRuntime(states);
        command.emit('other');
        command.emit('toggle-page-translation');
        command.emit('open-translation-window');
        command.emit('open-translation-window');
        expect(api.windows.create).toHaveBeenCalledExactlyOnceWith({
            url: 'chrome-extension://fixture/sidepanel.html', type: 'popup', width: 520, height: 680,
        });
        opening.resolve();
        await settle();
        command.emit('open-translation-window');
        await settle();
        expect(log).toHaveBeenCalledExactlyOnceWith('[FluentRead] 翻译窗口打开失败', error);
        command.emit('open-translation-window');
        expect(api.windows.create).toHaveBeenCalledTimes(3);
        expect(api.tabs.create).not.toHaveBeenCalled();
    });
    it('supports toggle-page-translation keyboard command on Safari/MV2 regardless of toolbar click mode', async () => {
        const command = event();
        api.commands = {onCommand: command};
        api.tabs.query = vi.fn()
            .mockResolvedValueOnce([{id: 9, url: 'https://example.com/article'}])
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([{id: 9, url: 'https://example.com/article'}])
            .mockResolvedValueOnce([{}])
            .mockResolvedValueOnce([])
            .mockRejectedValueOnce(new Error('tabs query failed'));
        env.config.toolbarClickAction = 'popup';
        api.runtime.getManifest.mockReturnValue({
            browser_action: {default_popup: 'popup.html'},
            commands: {'toggle-page-translation': {description: '__MSG_commandTogglePageTranslation__'}},
        });
        delete api.action;
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        installToolbarActionRuntime(states);
        command.emit('other');
        command.emit('open-translation-window');
        command.emit('toggle-page-translation', {id: 12, url: 'https://example.com/direct'});
        await settle();
        expect(commands()).toEqual([[12, {type: 'contextMenuTranslate', action: 'fullPage'}, {frameId: 0}]]);
        expect(api.tabs.query).not.toHaveBeenCalled();
        command.emit('toggle-page-translation');
        await settle();
        expect(commands()).toEqual([
            [12, {type: 'contextMenuTranslate', action: 'fullPage'}, {frameId: 0}],
            [9, {type: 'contextMenuTranslate', action: 'fullPage'}, {frameId: 0}],
        ]);
        command.emit('toggle-page-translation');
        await settle();
        expect(commands()).toEqual([
            [12, {type: 'contextMenuTranslate', action: 'fullPage'}, {frameId: 0}],
            [9, {type: 'contextMenuTranslate', action: 'fullPage'}, {frameId: 0}],
            [9, {type: 'contextMenuTranslate', action: 'restore'}, {frameId: 0}],
        ]);
        expect(api.tabs.query).toHaveBeenCalledWith({active: true, currentWindow: true});
        command.emit('toggle-page-translation');
        await settle();
        expect(commands()).toHaveLength(3);
        command.emit('toggle-page-translation');
        await settle();
        expect(log).toHaveBeenCalledWith('[FluentRead] 快捷键翻译活动标签页查询失败', expect.any(Error));
    });
    it('兼容 action 与 browserAction，缺少能力或默认面板时保持原入口', async () => {
        for (const mode of ['missing', 'no-setPopup', 'no-onClicked', 'no-popup', 'browserAction']) {
            delete api.action;delete api.browserAction;
            if (mode === 'no-setPopup') api.action = {onClicked: event()};
            if (mode === 'no-onClicked') api.action = {setPopup: action.setPopup};
            if (mode === 'no-popup') {api.action = action;api.runtime.getManifest.mockReturnValue({});}
            if (mode === 'browserAction') {api.browserAction = action;api.runtime.getManifest.mockReturnValue({browser_action: {default_popup: 'legacy.html'}});}
            installToolbarActionRuntime(states);await settle();
        }
        expect(action.onClicked.listeners).toHaveLength(1);
        expect(action.setPopup).toHaveBeenCalledExactlyOnceWith({popup: ''});
        change({toolbarClickAction: 'popup'});await settle();
        expect(action.setPopup).toHaveBeenLastCalledWith({popup: 'legacy.html'});
    });
    it('等待配置水合再处理首击，非翻译模式和无效标签不发翻译', async () => {
        const hydration = deferred<void>();env.ready = hydration.promise;env.config.toolbarClickAction = 'popup';
        installToolbarActionRuntime(states);click();await settle();expect(api.tabs.sendMessage).not.toHaveBeenCalled();
        env.config.toolbarClickAction = 'translate';hydration.resolve();await settle();expect(commands()).toHaveLength(1);
        for (const id of [undefined, -1, 1.5, '9']) action.onClicked.emit({id, url: 'https://example.com/article'});
        await settle();expect(commands()).toHaveLength(1);
        change({toolbarClickAction: 'popup'});click();await settle();expect(commands()).toHaveLength(1);
    });
    it('设置写入串行，最后选择胜出，无关配置变动不重写；失败可重试', async () => {
        const write = deferred<void>();action.setPopup.mockReturnValueOnce(write.promise);
        installToolbarActionRuntime(states);await settle();
        change({to: 'en'});change({toolbarClickAction: 'popup'});change({toolbarClickAction: 'translate'});
        expect(action.setPopup).toHaveBeenCalledTimes(1);write.resolve();await settle();
        expect(action.setPopup.mock.calls).toEqual([[{popup: ''}], [{popup: 'popup.html'}], [{popup: ''}]]);
        const error = new Error('native popup failed'), log = vi.spyOn(console, 'error').mockImplementation(() => {});
        action.setPopup.mockRejectedValueOnce(error);change({toolbarClickAction: 'popup'});await settle();
        expect(log).toHaveBeenCalledExactlyOnceWith('[FluentRead] 工具栏点击设置同步失败', error);
        change({toolbarClickAction: 'translate'});await settle();expect(action.setPopup).toHaveBeenLastCalledWith({popup: ''});
    });
    it('同页连续点击按真实状态翻译、恢复、再翻译，其他页互不阻塞', async () => {
        installToolbarActionRuntime(states);await settle();
        const read = deferred<any>();api.tabs.sendMessage.mockReturnValueOnce(read.promise);
        click();click();click();click(10);await settle();
        expect(commands().map(([id]: any[]) => id)).toEqual([10]);
        read.resolve({status: 'success', isTranslated: false});await settle();
        expect(commands().map(([id, message]: any[]) => [id, message.action])).toEqual([[10, 'fullPage'], [9, 'fullPage'], [9, 'restore'], [9, 'fullPage']]);
        expect(api.tabs.sendMessage.mock.calls.every(([, , target]: any[]) => target.frameId === 0)).toBe(true);
    });
    it('冷 worker 不依赖缓存，已翻译页面首击恢复', async () => {
        pageStates.set(9, true);installToolbarActionRuntime(states);click();await settle();
        expect(commands()[0][1].action).toBe('restore');expect(states.get(9).isTranslated).toBe(false);
    });
    it('标签页尚未提供 URL 时仍回源查询，不把未知页面当成 PDF', async () => {
        installToolbarActionRuntime(states);action.onClicked.emit({id: 9});await settle();
        expect(commands()).toHaveLength(1);expect(commands()[0][1].action).toBe('fullPage');
    });
    it('扩展关闭打开来源固定的面板，站点停用只给出提示且不改配置', async () => {
        env.config.on = false;installToolbarActionRuntime(states);click();await settle();
        expect(api.tabs.create).toHaveBeenCalledExactlyOnceWith({url: 'chrome-extension://fixture/popup.html?sourceTabId=9'});
        change({on: true, disabledExtensionDomains: ['example.com']});click();await settle();
        expect(env.feedback).toHaveBeenCalledWith(9, {}, 'disabled', expect.any(Function));
        expect(api.tabs.sendMessage).not.toHaveBeenCalled();expect(env.config.disabledExtensionDomains).toEqual(['example.com']);
    });
    it('PDF 复用阅读器入口，不等待不存在的内容脚本', async () => {
        installToolbarActionRuntime(states);click(9, 'https://example.com/paper.pdf');await settle();
        expect(api.tabs.sendMessage).not.toHaveBeenCalled();expect(api.tabs.create.mock.calls[0][0].url).toContain('/document.html#pdf=');
        expect(api.tabs.create.mock.calls[0][0].url).toContain('paper.pdf');
    });
    it.each([undefined, {status: 'failed'}, {status: 'disabled'}])('不成功的状态回复 %j 不启动翻译', async response => {
        installToolbarActionRuntime(states);api.tabs.sendMessage.mockResolvedValueOnce(response);click();await settle();
        expect(commands()).toHaveLength(0);expect(env.feedback).toHaveBeenCalledWith(9, {}, response?.status === 'disabled' ? 'disabled' : 'unavailable', expect.any(Function));
    });
    it('动作拒绝显示失败反馈，后续点击仍可重试', async () => {
        installToolbarActionRuntime(states);api.tabs.sendMessage.mockResolvedValueOnce({status: 'success'}).mockResolvedValueOnce({status: 'failed'});
        click();await settle();expect(env.feedback).toHaveBeenCalledWith(9, {}, 'failed', expect.any(Function));
        click();await settle();expect(commands()).toHaveLength(2);
    });
    it('无接收者打开面板，面板创建失败保留诊断，下一次仍可使用', async () => {
        const error = new Error('tab unavailable'), log = vi.spyOn(console, 'error').mockImplementation(() => {});
        installToolbarActionRuntime(states);api.tabs.sendMessage.mockRejectedValueOnce(error);api.tabs.create.mockRejectedValueOnce(error);
        click();await settle();expect(log).toHaveBeenCalledExactlyOnceWith('[FluentRead] 快捷面板打开失败', error);
        click();await settle();expect(commands()).toHaveLength(1);
    });
    it.each(['navigate', 'close', 'mode'])('%s 期间迟到的查询或拒绝不向其他文档发命令或打开面板', async mode => {
        installToolbarActionRuntime(states);const read = deferred<any>();api.tabs.sendMessage.mockReturnValueOnce(read.promise);
        click();click();await settle();
        if (mode === 'navigate') api.tabs.onUpdated.emit(9, {status: 'loading', url: 'https://example.com/next'});
        if (mode === 'close') api.tabs.onRemoved.emit(9);
        if (mode === 'mode') change({toolbarClickAction: 'popup'});
        read.resolve({status: 'success', isTranslated: false});await settle();
        expect(commands()).toHaveLength(0);expect(api.tabs.create).not.toHaveBeenCalled();
    });
    it('导航后的新页不等旧页查询，非加载更新保留原队列', async () => {
        installToolbarActionRuntime(states);const read = deferred<any>();api.tabs.sendMessage.mockReturnValueOnce(read.promise);
        click();await settle();api.tabs.onUpdated.emit(9, {status: 'complete'});click();await settle();expect(commands()).toHaveLength(0);
        api.tabs.onUpdated.emit(9, {status: 'loading', url: 'https://example.com/next'});click();await settle();expect(commands()).toHaveLength(1);
        read.resolve({status: 'success'});await settle();expect(commands()).toHaveLength(1);
    });
    it('动作开始后的导航抑制迟到失败反馈', async () => {
        installToolbarActionRuntime(states);const actionReply = deferred<any>();
        api.tabs.sendMessage.mockResolvedValueOnce({status: 'success'}).mockReturnValueOnce(actionReply.promise);
        click();await settle();api.tabs.onUpdated.emit(9, {status: 'loading', url: 'https://example.com/next'});actionReply.resolve({status: 'failed'});await settle();
        expect(env.feedback).not.toHaveBeenCalled();
    });
    it('子 frame loading 与同文档锚点更新保留工具栏点击与排队，真实同址探活重载才作废', async () => {
        const {createTabTranslationStateReader} = await import('@/src/app/background/tabTranslationQuery');
        installToolbarActionRuntime(states);
        api.tabs.onUpdated.emit(9, {status: 'complete'}, {url: 'https://example.com/article'});
        const firstRead = deferred<any>();
        api.tabs.sendMessage.mockReturnValueOnce(firstRead.promise);
        click();await settle();
        // 子 frame loading 和同文档锚点 loading 都不中断在途点击。
        api.tabs.onUpdated.emit(9, {status: 'loading'}, {url: 'https://example.com/article'});
        api.tabs.onUpdated.emit(9, {status: 'loading', url: 'https://example.com/article#part-2'});
        firstRead.resolve({status: 'success', isTranslated: false});
        await settle();
        expect(commands()).toHaveLength(1);
        // 若共享探活确认顶层文档重载失联，则作废后续在途点击。
        const secondRead = deferred<any>();
        api.tabs.sendMessage.mockReturnValueOnce(secondRead.promise);
        click();await settle();
        api.tabs.sendMessage.mockRejectedValueOnce(new Error('document unloaded'));
        await createTabTranslationStateReader(states)(9, {force: true, joinKey: 'loading', probeLoading: true});
        secondRead.resolve({status: 'success', isTranslated: false});
        await settle();
        expect(commands()).toHaveLength(1);
    });
    it('导航时的消息拒绝不打开新面板', async () => {
        installToolbarActionRuntime(states);let reject!: (error: Error) => void;
        api.tabs.sendMessage.mockReturnValueOnce(new Promise((_, no) => {reject = no;}));
        click();await settle();api.tabs.onRemoved.emit(9);reject(new Error('closed'));await settle();
        expect(api.tabs.create).not.toHaveBeenCalled();
    });
    it.each(['query', 'action'])('%s 超时释放队列，不自动重发翻译', async phase => {
        vi.useFakeTimers();installToolbarActionRuntime(states);
        if (phase === 'action') api.tabs.sendMessage.mockResolvedValueOnce({status: 'success'});
        api.tabs.sendMessage.mockReturnValueOnce(new Promise(() => {}));click();await settle();
        await vi.advanceTimersByTimeAsync(phase === 'query' ? 3000 : 5000);await settle();
        expect(api.tabs.create).toHaveBeenCalledOnce();expect(commands()).toHaveLength(phase === 'query' ? 0 : 1);
        click();await settle();expect(commands()).toHaveLength(phase === 'query' ? 1 : 2);expect(vi.getTimerCount()).toBe(0);
    });
    it('面板 URL 绑定原网页而非新标签页', async () => {
        await openToolbarQuickPanel(123);expect(api.tabs.create).toHaveBeenCalledWith({url: 'chrome-extension://fixture/popup.html?sourceTabId=123'});
    });
    it('一键翻译模式下同步悬停提示，切回快捷面板恢复默认提示并响应界面语言切换', async () => {
        action.setTitle = vi.fn().mockResolvedValue(undefined);
        api.runtime.getManifest.mockReturnValue({action: {default_popup: 'popup.html', default_title: '流畅阅读 · 网页翻译、划词翻译'}});
        installToolbarActionRuntime(states);await settle();
        expect(action.setTitle).toHaveBeenLastCalledWith({title: '流畅阅读 · 单击翻译 / 原文，右键可打开快捷面板和菜单栏'});
        expect(action.setPopup).toHaveBeenCalledTimes(1);

        change({uiLanguage: 'en-US'});await settle();
        expect(action.setPopup).toHaveBeenCalledTimes(1);
        expect(action.setTitle).toHaveBeenLastCalledWith({title: 'FluentRead · Click to translate / restore, right-click for quick panel and menu'});

        change({toolbarClickAction: 'popup'});await settle();
        expect(action.setTitle).toHaveBeenLastCalledWith({title: '流畅阅读 · 网页翻译、划词翻译'});

        const titleCalls = action.setTitle.mock.calls.length;
        change({uiLanguage: 'ja-JP'});await settle();
        expect(action.setTitle).toHaveBeenCalledTimes(titleCalls);
    });
    it('未解析的 manifest 占位符和 MV2 browser_action 默认提示均可正确回退并响应语言切换', async () => {
        action.setTitle = vi.fn().mockResolvedValue(undefined);
        env.config.toolbarClickAction = 'popup';
        api.runtime.getManifest.mockReturnValue({action: {default_popup: 'popup.html', default_title: '__MSG_extensionToolbarTitle__'}});
        installToolbarActionRuntime(states);await settle();
        expect(action.setTitle).toHaveBeenLastCalledWith({title: '流畅阅读 · 网页翻译、划词翻译'});

        change({uiLanguage: 'en-US'});await settle();
        expect(action.setTitle).toHaveBeenLastCalledWith({title: 'FluentRead · Translate pages and selected text'});

        delete api.action;
        const legacySetTitle = vi.fn().mockResolvedValue(undefined);
        api.browserAction = {setPopup: vi.fn().mockResolvedValue(undefined), setTitle: legacySetTitle, onClicked: event()};
        api.runtime.getManifest.mockReturnValue({browser_action: {default_popup: 'legacy.html', default_title: 'Legacy Title'}});
        installToolbarActionRuntime(states);await settle();
        expect(legacySetTitle).toHaveBeenLastCalledWith({title: 'Legacy Title'});
    });
    it('悬停提示同步丢弃过期更新，写入失败记录诊断且后续切换仍可恢复', async () => {
        const firstWrite = deferred<void>();
        const bundleLoad = deferred<boolean>();
        action.setTitle = vi.fn().mockReturnValueOnce(firstWrite.promise).mockResolvedValue(undefined);
        api.runtime.getManifest.mockReturnValue({action: {default_popup: 'popup.html', default_title: 'Default Title'}});
        installToolbarActionRuntime(states);await settle();

        change({toolbarClickAction: 'popup'});
        change({toolbarClickAction: 'translate', uiLanguage: 'ja-JP'});
        env.ensureBundle.mockReturnValueOnce(bundleLoad.promise);
        firstWrite.resolve();await settle();
        change({toolbarClickAction: 'popup'});
        bundleLoad.resolve(true);await settle();
        expect(action.setTitle.mock.calls).toEqual([
            [{title: '流畅阅读 · 单击翻译 / 原文，右键可打开快捷面板和菜单栏'}],
            [{title: 'Default Title'}],
        ]);

        const error = new Error('native title failed'), log = vi.spyOn(console, 'error').mockImplementation(() => {});
        action.setTitle.mockRejectedValueOnce(error);
        change({toolbarClickAction: 'translate', uiLanguage: 'zh-CN'});await settle();
        expect(log).toHaveBeenCalledExactlyOnceWith('[FluentRead] 工具栏提示同步失败', error);

        change({toolbarClickAction: 'popup'});await settle();
        expect(action.setTitle).toHaveBeenLastCalledWith({title: 'Default Title'});
    });
    it('Thunderbird 主工具栏按钮始终保留默认 popup，不因一键翻译偏好被置空锁死', async () => {
        env.capabilities.browser = 'thunderbird';
        env.config.toolbarClickAction = 'translate';
        api.browserAction = {setPopup: vi.fn().mockResolvedValue(undefined), setTitle: vi.fn().mockResolvedValue(undefined), onClicked: event()};
        delete api.action;
        api.runtime.getManifest.mockReturnValue({browser_action: {default_popup: 'popup.html', default_title: 'FluentRead'}});
        installToolbarActionRuntime(states);
        await settle();
        expect(api.browserAction.setPopup).not.toHaveBeenCalled();
        expect(api.browserAction.setTitle).not.toHaveBeenCalled();
        expect(api.browserAction.onClicked.listeners).toHaveLength(0);
    });
    it('工具栏提示八语言目录保持键集完整且不包含换行符', () => {
        expect(toolbarActionMessages['zh-CN']).toBe(toolbarActionChineseMessages);
        expect(Object.keys(toolbarActionMessages).sort()).toEqual(UI_LANGUAGE_OPTIONS.map(({value}) => value).sort());
        for (const catalog of Object.values(toolbarActionMessages)) {
            expect(Object.keys(catalog).sort()).toEqual(['toolbar.title.default', 'toolbar.title.translate']);
            for (const text of Object.values(catalog)) {
                expect(text.trim()).toBe(text);
                expect(text.length).toBeGreaterThan(0);
                expect(text).not.toMatch(/[\r\n]/u);
            }
        }
    });
});
