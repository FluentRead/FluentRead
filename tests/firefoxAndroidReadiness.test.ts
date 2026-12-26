/**
 * @file tests/firefoxAndroidReadiness.test.ts
 * 文件职责：验证 Firefox for Android (Fenix) 缺失桌面 WebExtension API 时的后台启动、能力收窄、回退路径与移动端 Popup 生命周期。
 * 主要内容：在严格 Firefox Android API 模拟下启动 startBackgroundApp() 并断言零控制台错误/告警；测试原生 PDF 选区标签页回退、部分 browserAction 角标防护、圈选截图 API 缺失结构化报错、capabilities Android 能力收窄、材料备份缺失 downloads 回退及 Popup Android 布局与 bfcache 清理。
 * 模块边界：覆盖运行时就绪契约，不伪造真机验收或声明 manifest gecko_android 字段。
 */
import 'fake-indexeddb/auto';
import {afterEach, describe, expect, it, vi} from 'vitest';
vi.mock('webextension-polyfill', () => ({
    default: new Proxy({}, {
        get: (_target, prop) => (globalThis as unknown as {browser?: Record<PropertyKey, unknown>}).browser?.[prop],
    }),
}));
import {installBackgroundBadge} from '@/src/app/background/badgeRuntime';
import {TabTranslationStateStore} from '@/src/app/background/tabTranslationState';
import {createDefaultPopupViewModel} from '@/src/core/config/popupViewModel';
import {
    applyRuntimeBrowserConstraints,
    hasCaptureVisibleTabApi,
    resolveBrowserCapabilities,
} from '@/src/platform/browser/capabilities';
import {
    beginFirefoxMaterialBackup,
    beginMaterialBrowserBackup,
    prepareFirefoxMaterialBackupContext,
} from '@/src/features/vocabulary/materialBackupBrowserSave';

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
        hasListener: vi.fn((fn: (...args: unknown[]) => unknown) => listeners.includes(fn)),
        emit: (...args: unknown[]) => listeners.map(fn => fn(...args)),
    };
}

function createStrictFirefoxAndroidBrowserMock() {
    const storageData = new Map<string, unknown>();
    return {
        runtime: {
            id: '{3096bd53-3bda-4556-b076-ebf47442a5c1}',
            getURL: vi.fn((asset: string) => `moz-extension://fenix-test/${asset.replace(/^\//u, '')}`),
            getManifest: vi.fn(() => ({
                manifest_version: 2,
                version: '0.0.44',
                permissions: ['storage', 'unlimitedStorage', 'alarms', 'declarativeNetRequestWithHostAccess'],
                browser_specific_settings: {gecko: {id: '{3096bd53-3bda-4556-b076-ebf47442a5c1}', strict_min_version: '140.0'}},
            })),
            getPlatformInfo: vi.fn(async () => ({os: 'android', arch: 'arm'})),
            onMessage: createListenerRegistry(),
            onConnect: createListenerRegistry(),
            onInstalled: createListenerRegistry(),
            onStartup: createListenerRegistry(),
        },
        storage: {
            local: {
                get: vi.fn(async (key?: string | string[] | Record<string, unknown>) => {
                    if (typeof key === 'string') return storageData.has(key) ? {[key]: storageData.get(key)} : {};
                    if (Array.isArray(key)) return Object.fromEntries(key.filter(k => storageData.has(k)).map(k => [k, storageData.get(k)]));
                    return Object.fromEntries(storageData.entries());
                }),
                set: vi.fn(async (items: Record<string, unknown>) => {
                    for (const [k, v] of Object.entries(items)) storageData.set(k, v);
                }),
                remove: vi.fn(async (keys: string | string[]) => {
                    for (const k of Array.isArray(keys) ? keys : [keys]) storageData.delete(k);
                }),
            },
            onChanged: createListenerRegistry(),
        },
        tabs: {
            create: vi.fn(async ({url}: {url: string}) => ({id: 41, windowId: 7, url})),
            get: vi.fn(async (id: number) => ({id, windowId: 7, active: true, incognito: false})),
            getCurrent: vi.fn(async () => ({id: 41, windowId: 7, incognito: false})),
            query: vi.fn(async () => []),
            sendMessage: vi.fn(async () => ({status: 'success', isTranslated: false, isSiteDisabled: false, toolbarStatus: 'idle'})),
            onActivated: createListenerRegistry(),
            onUpdated: createListenerRegistry(),
            onRemoved: createListenerRegistry(),
            // Firefox Android lacks desktop-only captureVisibleTab and getZoom
            getZoom: undefined,
            captureVisibleTab: undefined,
        },
        alarms: {
            create: vi.fn(async () => undefined),
            clear: vi.fn(async () => true),
            get: vi.fn(async () => undefined),
            getAll: vi.fn(async () => []),
            onAlarm: createListenerRegistry(),
        },
        declarativeNetRequest: {
            getDynamicRules: vi.fn(async () => []),
            updateDynamicRules: vi.fn(async () => undefined),
        },
        // Partial browserAction on Fenix: setBadgeText exists, setIcon / setBadgeBackgroundColor / setBadgeTextColor absent
        browserAction: {
            setBadgeText: vi.fn(async () => undefined),
        },
        // Explicitly absent desktop-only WebExtension namespaces on Firefox Android
        action: undefined,
        windows: undefined,
        commands: undefined,
        sidebarAction: undefined,
        contextMenus: undefined,
        downloads: undefined,
        permissions: {
            request: vi.fn(async () => true),
            contains: vi.fn(async () => false),
        },
        extension: {
            inIncognitoContext: false,
            getViews: vi.fn(() => []),
        },
    };
}

describe('Firefox for Android (Fenix) runtime readiness closure', () => {
    it('boots startBackgroundApp() under strict Firefox Android API mock with zero console errors or warnings', async () => {
        const fenix = createStrictFirefoxAndroidBrowserMock();
        vi.stubGlobal('browser', fenix);
        vi.stubEnv('BROWSER', 'firefox');
        vi.stubEnv('MANIFEST_VERSION', '2');

        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

        vi.doMock('@/src/app/background/messageRuntime', () => ({
            installBackgroundMessageRuntime: vi.fn(() => undefined),
        }));
        vi.doMock('@/src/services/config/store', () => ({
            config: {requestHeaderRules: [], toolbarClickAction: 'popup', uiLanguage: 'zh-CN'},
            configReady: Promise.resolve(),
            subscribeConfig: vi.fn(() => () => {}),
        }));
        vi.doMock('@/src/services/config/autoBackupStore', () => ({
            configAutoBackupsReady: Promise.resolve(),
            getConfigAutoBackupsLastSavedAt: vi.fn(() => undefined),
            getConfigAutoBackupsSnapshot: vi.fn(() => ({entries: []})),
            captureConfigAutoBackup: vi.fn(async () => undefined),
        }));
        vi.doMock('@/src/features/image-translation/services/legacyOcrCleanup', () => ({
            cleanupLegacyTesseractArtifacts: vi.fn(async () => undefined),
        }));
        vi.doMock('@/src/app/background/officialSiteRuleRuntime', () => ({
            installOfficialSiteRuleMaintenance: vi.fn(() => undefined),
        }));

        const {startBackgroundApp} = await import('@/src/app/background/runtime');
        expect(() => startBackgroundApp()).not.toThrow();
        for (let i = 0; i < 10; i++) await Promise.resolve();

        expect(errorSpy).not.toHaveBeenCalled();
        expect(warnSpy).not.toHaveBeenCalled();
        // Partial browserAction with setBadgeText still installs cleanly and registers tab listeners
        expect(fenix.tabs.onActivated.addListener).toHaveBeenCalled();
    });

    it('falls back to browser.tabs.create in openNativePdfSelection when browser.windows.create is absent', async () => {
        const fenix = createStrictFirefoxAndroidBrowserMock();
        vi.stubGlobal('browser', fenix);
        vi.stubGlobal('crypto', {
            getRandomValues: (bytes: Uint8Array) => {
                bytes.fill(0);
                bytes[15] = 2;
                return bytes;
            },
        });
        const mod = await import('@/src/app/background/nativePdfSelection');
        const handler = mod.createNativePdfSelectionHandler<{sender: {id: string; url: string; frameId: number; tab: {id: number; windowId: number}}}>();

        const opened = await mod.openNativePdfSelection({
            text: 'Mobile PDF selection text',
            sourceUrl: 'https://arxiv.org/pdf/2501.00001.pdf',
            title: 'Arxiv Paper',
        });
        expect(opened).toBe(true);
        expect(fenix.tabs.create).toHaveBeenCalledWith({
            url: 'moz-extension://fenix-test/selection.html#token=00000000000000000000000000000002',
        });

        const claimed = await handler.handle(
            {type: 'claimNativePdfSelection', token: '00000000000000000000000000000002'} as never,
            {
                sender: {
                    id: fenix.runtime.id,
                    url: 'moz-extension://fenix-test/selection.html',
                    frameId: 0,
                    tab: {id: 41, windowId: 7},
                },
            },
        );
        expect(claimed).toEqual({
            text: 'Mobile PDF selection text',
            sourceUrl: 'https://arxiv.org/pdf/2501.00001.pdf',
            title: 'Arxiv Paper',
        });
    });

    it.each([undefined, -1] as const)('binds native PDF selection by tabId when browser.tabs.create returns windowId=%s on Firefox Android', async windowId => {
        const fenix = createStrictFirefoxAndroidBrowserMock();
        fenix.tabs.create = vi.fn(async ({url}: {url: string}) => ({id: 88, windowId: windowId as number, url}));
        vi.stubGlobal('browser', fenix);
        vi.stubGlobal('crypto', {
            getRandomValues: (bytes: Uint8Array) => {
                bytes.fill(0);
                bytes[15] = 3;
                return bytes;
            },
        });
        const mod = await import('@/src/app/background/nativePdfSelection');
        const handler = mod.createNativePdfSelectionHandler<{sender: {id: string; url: string; frameId: number; tab: {id?: number; windowId?: number}}}>();

        expect(await mod.openNativePdfSelection({
            text: 'Android PDF tab-only selection',
            sourceUrl: 'https://arxiv.org/pdf/2502.00002.pdf',
            title: 'Tab Bound Paper',
        })).toBe(true);

        // Wrong tabId is still rejected
        expect(await handler.handle(
            {type: 'claimNativePdfSelection', token: '00000000000000000000000000000003'} as never,
            {sender: {id: fenix.runtime.id, url: 'moz-extension://fenix-test/selection.html', frameId: 0, tab: {id: 99, windowId}}},
        )).toBeNull();

        // Exact tabId succeeds even with missing/negative windowId
        expect(await handler.handle(
            {type: 'claimNativePdfSelection', token: '00000000000000000000000000000003'} as never,
            {sender: {id: fenix.runtime.id, url: 'moz-extension://fenix-test/selection.html', frameId: 0, tab: {id: 88, windowId}}},
        )).toEqual({
            text: 'Android PDF tab-only selection',
            sourceUrl: 'https://arxiv.org/pdf/2502.00002.pdf',
            title: 'Tab Bound Paper',
        });
    });

    it('handles partial, unsupported-rejecting, and badge-less browserAction safely in installBackgroundBadge', async () => {
        const fenix = createStrictFirefoxAndroidBrowserMock();
        vi.stubGlobal('browser', fenix);
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        // 1. Partial browserAction: only setBadgeText exists (no setIcon, no setBadgeBackgroundColor, no setBadgeTextColor)
        const store = new TabTranslationStateStore();
        const badge = installBackgroundBadge(store);
        expect(badge.isSupported).toBe(true);
        store.set(41, {isTranslated: true, isSiteDisabled: false, toolbarStatus: 'translated'});
        await badge.update(41);
        expect(fenix.browserAction.setBadgeText).toHaveBeenLastCalledWith({tabId: 41, text: '✓'});
        store.reset(41);
        await badge.update(41);
        expect(fenix.browserAction.setBadgeText).toHaveBeenLastCalledWith({tabId: 41, text: ''});
        expect(errorSpy).not.toHaveBeenCalled();

        // 2. Fenix stub methods exist but reject with unsupported errors -> setBadgeText still runs with zero console.error
        const setBadgeText = vi.fn(async () => undefined);
        (fenix as {browserAction: Record<string, unknown>}).browserAction = {
            setIcon: vi.fn(async () => { throw new Error('browserAction.setIcon is not supported on Android'); }),
            setBadgeBackgroundColor: vi.fn(async () => { throw 'API not implemented'; }),
            setBadgeTextColor: vi.fn(async () => { throw new Error('setBadgeTextColor unsupported'); }),
            setBadgeText,
        };
        const rejectingStore = new TabTranslationStateStore();
        const rejectingBadge = installBackgroundBadge(rejectingStore);
        rejectingStore.set(42, {isTranslated: true, isSiteDisabled: false, toolbarStatus: 'translated'});
        await rejectingBadge.update(42);
        expect(setBadgeText).toHaveBeenLastCalledWith({tabId: 42, text: '✓'});
        expect(errorSpy).not.toHaveBeenCalled();

        // 3. Under Firefox Android UA, arbitrary non-fatal optional style rejections do not block setBadgeText
        vi.stubGlobal('navigator', {userAgent: 'Mozilla/5.0 (Android 15; Mobile; rv:142.0) Gecko/142.0 Firefox/142.0'});
        (fenix as {browserAction: Record<string, unknown>}).browserAction = {
            setIcon: vi.fn(async () => { throw new Error('fenix icon failure'); }),
            setBadgeBackgroundColor: vi.fn(async () => { throw null; }),
            setBadgeTextColor: vi.fn(async () => { throw new Error('fenix text color failure'); }),
            setBadgeText,
        };
        const androidStore = new TabTranslationStateStore();
        const androidBadge = installBackgroundBadge(androidStore);
        androidStore.set(43, {isTranslated: true, isSiteDisabled: false, toolbarStatus: 'error'});
        await androidBadge.update(43);
        expect(setBadgeText).toHaveBeenLastCalledWith({tabId: 43, text: '!'});
        expect(errorSpy).not.toHaveBeenCalled();

        // 4. Desktop UA with non-unsupported rejections in background/text color still bubble to console.error
        vi.stubGlobal('navigator', {userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:140.0) Gecko/20100101 Firefox/140.0'});
        (fenix as {browserAction: Record<string, unknown>}).browserAction = {
            setIcon: vi.fn(async () => undefined),
            setBadgeBackgroundColor: vi.fn(async () => { throw undefined; }),
            setBadgeTextColor: vi.fn(async () => undefined),
            setBadgeText,
        };
        const desktopStore = new TabTranslationStateStore();
        const desktopBadge = installBackgroundBadge(desktopStore);
        desktopStore.set(44, {isTranslated: true, isSiteDisabled: false, toolbarStatus: 'translated'});
        await desktopBadge.update(44);
        expect(errorSpy).toHaveBeenCalledTimes(1);

        (fenix as {browserAction: Record<string, unknown>}).browserAction = {
            setIcon: vi.fn(async () => undefined),
            setBadgeBackgroundColor: vi.fn(async () => undefined),
            setBadgeTextColor: vi.fn(async () => { throw new Error('temporary text color failure'); }),
            setBadgeText,
        };
        const desktopTextStore = new TabTranslationStateStore();
        const desktopTextBadge = installBackgroundBadge(desktopTextStore);
        desktopTextStore.set(45, {isTranslated: true, isSiteDisabled: false, toolbarStatus: 'translated'});
        await desktopTextBadge.update(45);
        expect(errorSpy).toHaveBeenCalledTimes(2);

        // 5. browserAction exists but lacks setBadgeText -> isSupported must be false
        (fenix as {browserAction: Record<string, unknown>}).browserAction = {};
        const unsupported = installBackgroundBadge(new TabTranslationStateStore());
        expect(unsupported.isSupported).toBe(false);
        await expect(unsupported.update(41)).resolves.toBeUndefined();
    });

    it('rejects cleanly with AREA_CAPTURE_UNSUPPORTED when tabs.captureVisibleTab is missing in areaRuntime', async () => {
        const fenix = createStrictFirefoxAndroidBrowserMock();
        vi.stubGlobal('browser', fenix);
        vi.doMock('@/src/app/background/handlers/areaTranslation', () => ({
            createAreaTranslationBackgroundHandlers: (opts: unknown) => opts,
            createAreaCaptureOwnershipVerifier: (fn: unknown) => fn,
        }));
        const {createAreaTranslationRuntime} = await import('@/src/app/background/areaRuntime');
        const runtime = createAreaTranslationRuntime(async () => undefined) as unknown as {
            captureVisibleTab: (windowId: number) => Promise<string>;
        };
        await expect(runtime.captureVisibleTab(7)).rejects.toMatchObject({
            message: '当前浏览器不支持可见区域截图',
            code: 'AREA_CAPTURE_UNSUPPORTED',
        });
    });

    it('narrows areaTranslation for Firefox Android when capture is unavailable while keeping core features enabled', () => {
        const firefox = resolveBrowserCapabilities({browser: 'firefox', manifestVersion: 2});
        const fenixUa = 'Mozilla/5.0 (Android 15; Mobile; rv:142.0) Gecko/142.0 Firefox/142.0';

        // Without captureVisibleTab -> areaTranslation narrowed to false; extensionDom/imageOcr/imageTranslation remain available
        const constrained = applyRuntimeBrowserConstraints(firefox, fenixUa, undefined, false);
        expect(constrained).toMatchObject({
            browser: 'firefox',
            manifestVersion: 2,
            extensionDom: true,
            offscreenDocument: false,
            browserTranslation: false,
            imageOcr: true,
            imageTranslation: true,
            areaTranslation: false,
            selectionTtsExtensionPlayback: true,
            selectionTtsPageFallback: true,
        });
        expect(Object.isFrozen(constrained)).toBe(true);

        // When captureVisibleTab IS explicitly available -> preserves areaTranslation: true and returns original capabilities object
        const withCapture = applyRuntimeBrowserConstraints(firefox, fenixUa, undefined, true);
        expect(withCapture).toBe(firefox);
        expect(withCapture.areaTranslation).toBe(true);

        // hasCaptureVisibleTabApi helper covers both true and false branches
        expect(hasCaptureVisibleTabApi({browser: {tabs: {captureVisibleTab: () => 'data:image/png;base64,'}}})).toBe(true);
        expect(hasCaptureVisibleTabApi({browser: {tabs: {}}})).toBe(false);
        expect(hasCaptureVisibleTabApi({})).toBe(false);
    });

    it.each([
        {context: 'content script (https:)', protocol: 'https:', hasCapture: false, expectedArea: false},
        {context: 'extension page without captureVisibleTab', protocol: 'moz-extension:', hasCapture: false, expectedArea: false},
        {context: 'extension page with captureVisibleTab', protocol: 'moz-extension:', hasCapture: true, expectedArea: true},
    ])('evaluates Firefox Android areaTranslation consistently on load in $context', async ({protocol, hasCapture, expectedArea}) => {
        vi.resetModules();
        vi.stubEnv('BROWSER', 'firefox');
        vi.stubEnv('MANIFEST_VERSION', '2');
        vi.stubGlobal('navigator', {userAgent: 'Mozilla/5.0 (Android 15; Mobile; rv:142.0) Gecko/142.0 Firefox/142.0'});
        vi.stubGlobal('location', {protocol});
        vi.stubGlobal('browser', hasCapture ? {tabs: {captureVisibleTab: vi.fn()}} : {tabs: {}});
        const {browserCapabilities: runtime} = await import('@/src/platform/browser/capabilities');
        expect(runtime.browser).toBe('firefox');
        expect(runtime.extensionDom).toBe(true);
        expect(runtime.areaTranslation).toBe(expectedArea);
    });

    it('returns unavailable cleanly from materialBackupBrowserSave when browser.downloads is missing on Firefox Android', async () => {
        const fenix = createStrictFirefoxAndroidBrowserMock();
        vi.stubGlobal('browser', fenix);
        vi.stubEnv('BROWSER', 'firefox');

        // Direct environment check
        const directChoice = await beginMaterialBrowserBackup('backup.json', {
            requestPermission: async () => true,
            directory: async () => ({} as FileSystemDirectoryHandle),
            locks: {} as LockManager,
            downloads: undefined as never,
            randomId: () => 'abc123',
            now: () => Date.now(),
            objectURL: () => 'blob:mock',
            revokeURL: () => {},
        });
        expect(directChoice).toEqual({status: 'unavailable'});

        // End-to-end Firefox wrapper when navigator.storage/locks exist but browser.downloads is undefined
        vi.stubGlobal('navigator', {
            userAgent: 'Mozilla/5.0 (Android 15; Mobile; rv:142.0) Gecko/142.0 Firefox/142.0',
            storage: {getDirectory: vi.fn(async () => ({}))},
            locks: {request: vi.fn()},
        });
        expect(await prepareFirefoxMaterialBackupContext()).toBe(true);
        expect(await beginFirefoxMaterialBackup('backup.json')).toEqual({status: 'unavailable'});
    });

    it('applies data-fluentread-android-popup on Firefox Android popup and cleans up/restores across bfcache transitions', async () => {
        vi.resetModules();
        const attrs = new Map<string, string>();
        const classSet = new Set<string>();
        const root = {
            dataset: {} as Record<string, string | undefined>,
            style: {removeProperty: vi.fn()},
            classList: {toggle: vi.fn((name: string, force?: boolean) => (force ? classSet.add(name) : classSet.delete(name))), remove: vi.fn((name: string) => classSet.delete(name))},
            hasAttribute: vi.fn((k: string) => attrs.has(k)),
            getAttribute: vi.fn((k: string) => attrs.get(k) ?? null),
            setAttribute: vi.fn((k: string, v: string) => { attrs.set(k, v); }),
            removeAttribute: vi.fn((k: string) => { attrs.delete(k); }),
        };
        const listeners = new Map<string, Set<(e: Event) => void>>();
        const mockWindow = {
            addEventListener: vi.fn((type: string, fn: (e: Event) => void) => {
                if (!listeners.has(type)) listeners.set(type, new Set());
                listeners.get(type)!.add(fn);
            }),
            removeEventListener: vi.fn((type: string, fn: (e: Event) => void) => {
                listeners.get(type)?.delete(fn);
            }),
            matchMedia: vi.fn(() => ({matches: false})),
        };
        const dispatch = (type: string, persisted: boolean) => {
            for (const fn of [...(listeners.get(type) ?? [])]) {
                fn({type, persisted} as unknown as Event);
            }
        };

        vi.stubGlobal('window', mockWindow);
        vi.stubGlobal('document', {documentElement: root, body: {}});

        const unmountCallbacks: Array<() => void> = [];
        vi.doMock('vue', () => ({
            createApp: vi.fn(() => ({
                use: vi.fn().mockReturnThis(),
                component: vi.fn().mockReturnThis(),
                onUnmount: vi.fn((cb: () => void) => { unmountCallbacks.push(cb); }),
                mount: vi.fn(),
            })),
        }));
        vi.doMock('@element-plus/icons-vue', () => ({Coffee: {}}));
        vi.doMock('@/src/platform/browser/capabilities', () => ({
            browserCapabilities: {browser: 'firefox', manifestVersion: 2},
        }));
        vi.stubGlobal('browser', {
            runtime: {
                getPlatformInfo: vi.fn(async () => ({os: 'android'})),
                getManifest: () => ({version: '0.0.44'}),
                sendMessage: vi.fn(async () => ({
                    success: true,
                    vm: {
                        ...createDefaultPopupViewModel('0.0.44'),
                        uiLanguageSetupCompleted: true,
                        uiLanguage: 'zh-CN',
                        interfaceFont: 'system',
                        interfaceSkin: 'default',
                        interfaceSkinMode: 'fixed',
                        theme: 'light',
                    },
                })),
            },
            storage: {
                session: {get: vi.fn(async () => ({}))},
                onChanged: {addListener: vi.fn(), removeListener: vi.fn()},
            },
            tabs: {getCurrent: vi.fn(async () => undefined)},
            extension: {getViews: vi.fn(() => [])},
        });
        vi.doMock('@/src/ui/i18n', () => ({configureUiI18nRuntimePorts: vi.fn(), createUiI18nPlugin: vi.fn(() => ({}))}));
        vi.doMock('@/src/services/config/store', () => ({
            config: {
                uiLanguageSetupCompleted: true,
                uiLanguage: 'zh-CN',
                interfaceFont: 'system',
                interfaceSkin: 'default',
                interfaceSkinMode: 'default',
                theme: 'light',
            },
            configReady: Promise.resolve(),
            getConfigRevision: () => 0,
            requestConfigPatch: vi.fn(),
            subscribeConfig: () => () => {},
            getConfigHydrationStatus: () => 'ready',
        }));
        vi.doMock('@/src/platform/i18n/uiLanguageBundles', () => ({
            ensureUiLanguageBundle: vi.fn(async () => true),
            prepareUiLanguageBundleForBoot: vi.fn(async () => undefined),
            ensurePopupUiLanguageBundle: vi.fn(async () => true),
            preparePopupUiLanguageBundleForBoot: vi.fn(async () => undefined),
        }));
        vi.doMock('@/src/ui/interfaceAppearance', () => ({
            applyInterfaceSkin: vi.fn(),
            applyInterfaceTheme: vi.fn(),
            configureInterfaceFontRuntime: vi.fn(),
            applyInterfaceReducedMotion: vi.fn(),
            persistPopupStartupAppearance: vi.fn(),
            prepareInterfaceFont: vi.fn(async () => undefined),
            resolveRuntimeInterfaceSkin: vi.fn(() => 'default'),
        }));
        vi.doMock('@/src/app/popup/PopupApp.vue', () => ({default: {}}));

        const {mountPreparedPopupApp} = await import('@/src/app/popup/mount');
        await mountPreparedPopupApp('#app');
        for (let i = 0; i < 6; i++) await Promise.resolve();

        expect(attrs.get('data-fluentread-android-popup')).toBe('');

        // bfcache pagehide (persisted=true) releases layout marker cleanly
        dispatch('pagehide', true);
        expect(attrs.has('data-fluentread-android-popup')).toBe(false);

        // bfcache pageshow (persisted=true) restores layout marker cleanly
        dispatch('pageshow', true);
        expect(attrs.get('data-fluentread-android-popup')).toBe('');

        // Final non-persisted pagehide disposes listeners and clears marker
        dispatch('pagehide', false);
        expect(attrs.has('data-fluentread-android-popup')).toBe(false);
        expect(mockWindow.removeEventListener).toHaveBeenCalledWith('pagehide', expect.any(Function));
        expect(mockWindow.removeEventListener).toHaveBeenCalledWith('pageshow', expect.any(Function));
    });
});
