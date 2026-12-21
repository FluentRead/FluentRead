/**
 * @file tests/safariReadiness.test.ts
 * 文件职责：验证 Safari MV2（macOS / iOS）运行时的后台启动、角标样式降级、右键菜单兼容、选项页回退、会话存储降级与云备份默认方式。
 * 主要内容：模拟 Safari MV2 后台与扩展页环境，断言角标部分接口失败不阻断 setBadgeText、一键翻译模式下跳过不支持的 browser_action 菜单上下文并保留网页菜单、openOptionsPage 拒绝/缺失时回退到选项标签页、safari-web-extension 后台缺失 storage.session 时启用内存会话密钥材料降级，以及 CloudConfigBackup 在 Safari 默认选中 WebDAV 并尊重本地记忆。
 * 模块边界：验证确定性 Safari 运行时契约，不替代真实 macOS/iOS Safari 设备验收或 App Store 签名审核。
 */
import 'fake-indexeddb/auto';
import {parseHTML} from 'linkedom';
import {afterEach, describe, expect, it, vi} from 'vitest';

vi.mock('webextension-polyfill', () => ({
    default: new Proxy({}, {
        get: (_target, prop) => (globalThis as unknown as {browser?: Record<PropertyKey, unknown>}).browser?.[prop],
    }),
}));

const originalBrowser = (globalThis as {browser?: unknown}).browser;

afterEach(() => {
    (globalThis as {browser?: unknown}).browser = originalBrowser;
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetModules();
});

function createListenerRegistry() {
    const listeners: Array<(...args: unknown[]) => unknown> = [];
    return {
        addListener: vi.fn((fn: (...args: unknown[]) => unknown) => {
            listeners.push(fn);
        }),
        removeListener: vi.fn((fn: (...args: unknown[]) => unknown) => {
            const idx = listeners.indexOf(fn);
            if (idx >= 0) listeners.splice(idx, 1);
        }),
        emit: (...args: unknown[]) => listeners.map(fn => fn(...args)),
    };
}

function installDomGlobals() {
    const dom = parseHTML('<!doctype html><html><body></body></html>');
    const store = new Map<string, string>();
    const localStorageStub = {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => { store.set(key, String(value)); },
        removeItem: (key: string) => { store.delete(key); },
        clear: () => { store.clear(); },
    };
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.document);
    vi.stubGlobal('Element', dom.Element);
    vi.stubGlobal('HTMLElement', dom.HTMLElement);
    vi.stubGlobal('SVGElement', dom.SVGElement);
    vi.stubGlobal('Node', dom.Node);
    vi.stubGlobal('localStorage', localStorageStub);
    return {dom, localStorageStub};
}

describe('Safari MV2 运行时发布就绪契约', () => {
    it('Safari 角标在 setIcon/setBadgeBackgroundColor/setBadgeTextColor 抛错时平稳降级并仍写入 setBadgeText', async () => {
        vi.stubEnv('BROWSER', 'safari');
        vi.stubEnv('MANIFEST_VERSION', '2');
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const browserAction = {
            setIcon: vi.fn().mockRejectedValue(new Error('Invalid call to browserAction.setIcon')),
            setBadgeBackgroundColor: vi.fn().mockRejectedValue(new Error('Invalid call to browserAction.setBadgeBackgroundColor')),
            setBadgeTextColor: vi.fn().mockRejectedValue(new Error('Invalid call to browserAction.setBadgeTextColor')),
            setBadgeText: vi.fn().mockResolvedValue(undefined),
        };
        (globalThis as Record<string, unknown>).browser = {
            browserAction,
            tabs: {
                onActivated: createListenerRegistry(),
                onUpdated: createListenerRegistry(),
                onRemoved: createListenerRegistry(),
                sendMessage: vi.fn().mockResolvedValue({status: 'success', isTranslated: true, isSiteDisabled: false, toolbarStatus: 'translated'}),
            },
        };
        const {TabTranslationStateStore} = await import('@/src/app/background/tabTranslationState');
        const {installBackgroundBadge} = await import('@/src/app/background/badgeRuntime');
        const store = new TabTranslationStateStore();
        const badge = installBackgroundBadge(store);
        expect(badge.isSupported).toBe(true);
        store.set(11, {isTranslated: true, isSiteDisabled: false, toolbarStatus: 'translated'});
        await badge.update(11);
        expect(browserAction.setBadgeText).toHaveBeenCalledWith({tabId: 11, text: '✓'});
        expect(errorSpy).not.toHaveBeenCalled();
    });

    it('Safari 在一键翻译模式下跳过不支持的 browser_action 工具栏右键菜单，避免阻断网页右键菜单创建', async () => {
        vi.stubEnv('BROWSER', 'safari');
        vi.stubEnv('MANIFEST_VERSION', '2');
        const create = vi.fn().mockResolvedValue(undefined);
        (globalThis as Record<string, unknown>).browser = {
            contextMenus: {create},
            runtime: {
                getManifest: () => ({manifest_version: 2}),
                onMessage: createListenerRegistry(),
                sendMessage: vi.fn().mockResolvedValue({success: true, value: null}),
            },
        };
        const {createToolbarQuickPanelMenu} = await import('@/src/app/background/toolbarActionRuntime');
        await createToolbarQuickPanelMenu('zh-CN');
        expect(create).not.toHaveBeenCalled();
    });

    it('Safari 选项页导航在 runtime.openOptionsPage 拒绝或缺失时回退到 options.html 标签页，非 Safari 仍传播拒绝', async () => {
        const tabsCreate = vi.fn().mockResolvedValue({id: 77});
        const openOptionsPage = vi.fn().mockRejectedValue(new Error('openOptionsPage unavailable on iOS Safari'));
        (globalThis as Record<string, unknown>).browser = {
            runtime: {
                id: 'safari-fixture-id',
                getManifest: () => ({manifest_version: 2, browser_action: {default_popup: 'popup.html'}}),
                getURL: (p: string) => `safari-web-extension://fixture/${p.replace(/^\/+/u, '')}`,
                openOptionsPage,
            },
            tabs: {create: tabsCreate},
        };
        const {createPopupNavigationHandlers} = await import('@/src/app/background/popupNavigation');

        // 1. Safari: openOptionsPage rejects -> fallback to tabs.create('/options.html')
        const safariHandlers = createPopupNavigationHandlers({browser: 'safari'});
        const safariOptions = safariHandlers.find(handler => handler.type === 'openOptionsPage')! as {handle(message: {type: 'openOptionsPage'}): Promise<{success: true}>};
        expect(await safariOptions.handle({type: 'openOptionsPage'})).toEqual({success: true});
        expect(openOptionsPage).toHaveBeenCalledTimes(1);
        expect(tabsCreate).toHaveBeenCalledWith({url: 'safari-web-extension://fixture/options.html'});

        // 2. Non-Safari: openOptionsPage rejects -> error propagates unchanged
        const chromeHandlers = createPopupNavigationHandlers({browser: 'chrome'});
        const chromeOptions = chromeHandlers.find(handler => handler.type === 'openOptionsPage')! as {handle(message: {type: 'openOptionsPage'}): Promise<{success: true}>};
        await expect(chromeOptions.handle({type: 'openOptionsPage'})).rejects.toThrow('openOptionsPage unavailable on iOS Safari');

        // 3. Missing openOptionsPage function -> fallback to tabs.create('/options.html')
        tabsCreate.mockClear();
        ((globalThis as Record<string, any>).browser.runtime as Record<string, unknown>).openOptionsPage = undefined;
        expect(await safariOptions.handle({type: 'openOptionsPage'})).toEqual({success: true});
        expect(tabsCreate).toHaveBeenCalledWith({url: 'safari-web-extension://fixture/options.html'});
    });

    it('safari-web-extension 后台页在缺失 browser.storage.session 时启用内存会话密钥降级且不阻断读写', async () => {
        const {dom} = installDomGlobals();
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const storageData = new Map<string, unknown>();
        vi.stubGlobal('location', {protocol: 'safari-web-extension:'});
        (globalThis as Record<string, unknown>).browser = {
            extension: {getBackgroundPage: () => dom.window},
            storage: {
                local: {
                    get: vi.fn(async (key: string) => ({[key]: storageData.get(key)})),
                    set: vi.fn(async (obj: Record<string, unknown>) => {
                        for (const [k, v] of Object.entries(obj)) storageData.set(k, v);
                    }),
                    remove: vi.fn(async (key: string) => {
                        storageData.delete(key);
                    }),
                },
                // Intentionally omit storage.session
            },
        };
        vi.doMock('@wxt-dev/storage', () => ({
            storage: {
                getItem: vi.fn(async (key: string) => {
                    if (key.startsWith('session:')) throw new Error('storage.session unavailable');
                    return storageData.get(key) ?? null;
                }),
                setItem: vi.fn(async (key: string, value: unknown) => {
                    if (key.startsWith('session:')) throw new Error('storage.session unavailable');
                    storageData.set(key, value);
                }),
                removeItem: vi.fn(async (key: string) => {
                    storageData.delete(key);
                }),
            },
        }));
        const {configStorage, isBackgroundContext} = await import('@/src/platform/storage/configStorageRuntime');
        expect(isBackgroundContext()).toBe(true);
        expect(configStorage.writeOwner).toBe(true);
        await configStorage.setItem('session:testSafariFallback', {token: 'ok'});
        expect(await configStorage.getItem('session:testSafariFallback')).toEqual({token: 'ok'});
        expect(warnSpy).toHaveBeenCalled();
        vi.doUnmock('@wxt-dev/storage');
    });

    it('Safari 云备份界面隐藏仅限 Chrome 的 Google Drive 并固定以 WebDAV 作为主方式，非 Safari 仍支持双向切换与记忆', async () => {
        const {dom, localStorageStub} = installDomGlobals();
        vi.stubEnv('BROWSER', 'safari');
        vi.stubEnv('MANIFEST_VERSION', '2');

        const {createApp, defineComponent, h, nextTick} = await import('vue');
        vi.doMock('@/src/ui/i18n', () => ({useUiI18n: () => ({t: (key: string) => key})}));
        vi.doMock('element-plus/es/components/alert/style/css', () => ({}));
        vi.doMock('element-plus/es/components/tooltip/style/css', () => ({}));
        vi.doMock('element-plus', () => ({
            ElAlert: defineComponent({name: 'ElAlert', render: () => h('div')}),
            ElTooltip: defineComponent({name: 'ElTooltip', setup(_, {slots}) { return () => h('div', slots.default?.()); }}),
        }));
        vi.doMock('@element-plus/icons-vue', () => ({
            Lock: defineComponent({name: 'Lock', render: () => h('span')}),
        }));
        vi.doMock('@/src/features/settings/ui/FluentReadCloudSync.vue', () => ({
            default: defineComponent({name: 'FluentReadCloudSyncStub', render: () => h('div', {'data-testid': 'stub-fluentread-cloud'})}),
        }));
        vi.doMock('@/src/features/settings/ui/GoogleDriveSync.vue', () => ({
            default: defineComponent({name: 'GoogleDriveSyncStub', render: () => h('div', {'data-testid': 'stub-google-drive'})}),
        }));
        vi.doMock('@/src/features/settings/ui/WebDavBackup.vue', () => ({
            default: defineComponent({name: 'WebDavBackupStub', render: () => h('div', {'data-testid': 'stub-webdav'})}),
        }));
        vi.doMock('@/src/features/settings/ui/OneDriveSync.vue', () => ({
            default: defineComponent({name: 'OneDriveSyncStub', render: () => h('div', {'data-testid': 'stub-onedrive'})}),
        }));
        vi.doMock('@/src/features/settings/ui/DropboxSync.vue', () => ({
            default: defineComponent({name: 'DropboxSyncStub', render: () => h('div', {'data-testid': 'stub-dropbox'})}),
        }));
        vi.doMock('@/src/features/settings/ui/GitHubGistSync.vue', () => ({
            default: defineComponent({name: 'GitHubGistSyncStub', render: () => h('div', {'data-testid': 'stub-github-gist'})}),
        }));
        vi.doMock('@/src/features/settings/ui/BrowserSyncBackup.vue', () => ({
            default: defineComponent({name: 'BrowserSyncBackupStub', render: () => h('div', {'data-testid': 'stub-browser-sync'})}),
        }));

        const mountCloud = async () => {
            const {default: CloudConfigBackup} = await import('@/src/features/settings/ui/CloudConfigBackup.vue');
            const host = dom.document.createElement('div');
            dom.document.body.appendChild(host);
            const app = createApp(CloudConfigBackup);
            app.component('ElIcon', defineComponent({name: 'ElIcon', setup(_, {slots}) { return () => h('span', slots.default?.()); }}));
            app.mount(host as unknown as Element);
            return {host, unmount: () => app.unmount()};
        };

        // Safari hides Google Drive and ignores any stale saved google-drive value.
        localStorageStub.setItem('fluentread-cloud-backup-method', 'google-drive');
        const safariMount = await mountCloud();
        await vi.waitFor(() => {
            expect(safariMount.host.querySelector('[data-testid="stub-webdav"]')).not.toBeNull();
        });
        expect(safariMount.host.querySelector('[data-testid="stub-google-drive"]')).toBeNull();
        expect(safariMount.host.querySelector('[data-testid="cloud-method-google-drive"]')).toBeNull();
        safariMount.unmount();

        // Chrome keeps both options, defaults to Google Drive, and persists WebDAV switch.
        vi.resetModules();
        vi.stubEnv('BROWSER', 'chrome');
        vi.stubEnv('MANIFEST_VERSION', '3');
        localStorageStub.clear();
        const chromeFirst = await mountCloud();
        await vi.waitFor(() => {
            expect(chromeFirst.host.querySelector('[data-testid="stub-google-drive"]')).not.toBeNull();
        });
        const webdavRadio = chromeFirst.host.querySelector('[data-testid="cloud-method-webdav"]') as HTMLInputElement;
        expect(webdavRadio).not.toBeNull();
        webdavRadio.checked = true;
        webdavRadio.dispatchEvent(new dom.window.Event('change', {bubbles: true}));
        await nextTick();
        await vi.waitFor(() => {
            expect(chromeFirst.host.querySelector('[data-testid="stub-webdav"]')).not.toBeNull();
        });
        expect(localStorageStub.getItem('fluentread-cloud-backup-method')).toBe('webdav');
        chromeFirst.unmount();

        const chromeSecond = await mountCloud();
        await vi.waitFor(() => {
            expect(chromeSecond.host.querySelector('[data-testid="stub-webdav"]')).not.toBeNull();
        });
        chromeSecond.unmount();

        vi.doUnmock('@/src/ui/i18n');
        vi.doUnmock('element-plus/es/components/alert/style/css');
        vi.doUnmock('element-plus/es/components/tooltip/style/css');
        vi.doUnmock('element-plus');
        vi.doUnmock('@element-plus/icons-vue');
        vi.doUnmock('@/src/features/settings/ui/FluentReadCloudSync.vue');
        vi.doUnmock('@/src/features/settings/ui/GoogleDriveSync.vue');
        vi.doUnmock('@/src/features/settings/ui/WebDavBackup.vue');
        vi.doUnmock('@/src/features/settings/ui/OneDriveSync.vue');
        vi.doUnmock('@/src/features/settings/ui/DropboxSync.vue');
        vi.doUnmock('@/src/features/settings/ui/GitHubGistSync.vue');
        vi.doUnmock('@/src/features/settings/ui/BrowserSyncBackup.vue');
    });
});
