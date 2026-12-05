/**
 * @file tests/safariSitePermissions.test.ts
 * 文件职责：验证 Safari origin 权限工具、八语言模块化权限文案、EdgeAiResourceHub Safari 徽章过滤及 ServiceConfiguration Safari 接口域名一键授权。
 * 主要内容：覆盖 safariSitePermissions.ts 全部语句、分支、函数与行（URL 归一化、同步点击手势授权、超时与中止、事件订阅及异常兜底），校验 safariPermissions.ts 八语言键与插值一致性，以及 Safari 下的端侧 AI 硬件徽章隐藏与服务配置页内联授权交互。
 * 模块边界：通过受控 webextension-polyfill 与能力桩验证确定性权限契约与 SFC 交互，不连接真实 Safari 进程或远程翻译接口。
 */
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {parseHTML} from 'linkedom';
import {afterEach, describe, expect, it, vi} from 'vitest';
import * as vue from 'vue';
import {Config} from '@/src/core/config/model';
import {options, services} from '@/src/core/config/catalog';
import {UI_LANGUAGE_OPTIONS} from '@/src/core/i18n/language';
import {UI_LANGUAGE_BUNDLES} from '@/src/core/i18n/bundles';
import {zhCNMessages} from '@/src/core/i18n/messages/zh-CN';
import {safariPermissionsChineseMessages, safariPermissionsMessages} from '@/src/core/i18n/messages/safariPermissions';
import {userscriptMessages} from '@/userscript/languageBundles';
import type {EdgeResourceHubSnapshot} from '@/src/core/edge-ai/types';

function deferred<T = unknown>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return {promise, resolve, reject};
}

async function settle() {
    for (let i = 0; i < 12; i++) await Promise.resolve();
    await vue.nextTick();
    await vue.nextTick();
}

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetModules();
});

async function loadPermissionsModule(browserName: string, mockBrowser: unknown) {
    vi.resetModules();
    vi.doMock('webextension-polyfill', () => ({default: mockBrowser}));
    vi.doMock('@/src/platform/browser/capabilities', () => ({
        browserCapabilities: {browser: browserName, manifestVersion: browserName === 'safari' ? 2 : 3},
    }));
    return import('@/src/platform/browser/safariSitePermissions');
}

describe('safariSitePermissions helper (100% coverage)', () => {
    it('normalizes HTTP/HTTPS URLs and patterns to valid origin match patterns and extracts display host', async () => {
        const mod = await loadPermissionsModule('safari', {});
        expect(mod.toOriginMatchPattern(null)).toBeNull();
        expect(mod.toOriginMatchPattern(undefined)).toBeNull();
        expect(mod.toOriginMatchPattern('   ')).toBeNull();
        expect(mod.toOriginMatchPattern('not-a-url')).toBeNull();
        expect(mod.toOriginMatchPattern('file:///tmp/index.html')).toBeNull();
        expect(mod.toOriginMatchPattern('safari-extension://abc/options.html')).toBeNull();
        expect(mod.toOriginMatchPattern('about:blank')).toBeNull();
        expect(mod.toOriginMatchPattern('https://api.deepseek.com/chat/completions?foo=1#bar')).toBe('https://api.deepseek.com/*');
        expect(mod.toOriginMatchPattern('  http://127.0.0.1:11434/v1/chat/completions  ')).toBe('http://127.0.0.1/*');
        expect(mod.toOriginMatchPattern('http://[::1]:8080/v1')).toBe('http://[::1]/*');
        expect(mod.toOriginMatchPattern('https://example.com/*')).toBe('https://example.com/*');

        expect(mod.getOriginDisplayHost('https://api.deepseek.com/chat/completions')).toBe('api.deepseek.com');
        expect(mod.getOriginDisplayHost('https://example.com/*')).toBe('example.com');
        expect(mod.getOriginDisplayHost('invalid')).toBe('');
    });

    it('checks origin access safely across non-Safari, invalid URLs, granted/missing, errors, timeouts, and aborts', async () => {
        const contains = vi.fn();
        const chromeMod = await loadPermissionsModule('chrome', {permissions: {contains}});
        expect(await chromeMod.hasSafariOriginAccess('invalid')).toBe('invalid');
        expect(await chromeMod.hasSafariOriginAccess('https://api.deepseek.com/v1')).toBe('granted');
        expect(contains).not.toHaveBeenCalled();

        const noApiMod = await loadPermissionsModule('safari', {});
        expect(await noApiMod.hasSafariOriginAccess('https://api.deepseek.com/v1')).toBe('unavailable');
        expect(await noApiMod.hasSafariOriginAccess('https://api.deepseek.com/v1', {timeoutMs: 0})).toBe('unavailable');

        const safariMod = await loadPermissionsModule('safari', {permissions: {contains}});
        const preAborted = new AbortController();
        preAborted.abort(new Error('already-aborted'));
        await expect(safariMod.hasSafariOriginAccess('https://api.deepseek.com/v1', {signal: preAborted.signal})).rejects.toThrow('already-aborted');

        contains.mockResolvedValueOnce(true);
        expect(await safariMod.hasSafariOriginAccess('https://api.deepseek.com/v1')).toBe('granted');
        expect(contains).toHaveBeenLastCalledWith({origins: ['https://api.deepseek.com/*']});

        contains.mockResolvedValueOnce(false);
        expect(await safariMod.hasSafariOriginAccess('https://api.deepseek.com/v1')).toBe('missing');

        contains.mockRejectedValueOnce(new Error('permission denied'));
        expect(await safariMod.hasSafariOriginAccess('https://api.deepseek.com/v1')).toBe('unavailable');

        contains.mockImplementationOnce(() => {
            throw new Error('sync throw');
        });
        expect(await safariMod.hasSafariOriginAccess('https://api.deepseek.com/v1')).toBe('unavailable');

        // Timeout settles as unavailable and ignores late resolution.
        vi.useFakeTimers();
        const slow = deferred<boolean>();
        contains.mockReturnValueOnce(slow.promise);
        const timedOut = safariMod.hasSafariOriginAccess('https://api.deepseek.com/v1', {timeoutMs: 50});
        await vi.advanceTimersByTimeAsync(50);
        expect(await timedOut).toBe('unavailable');
        slow.resolve(true);
        await Promise.resolve();
        vi.useRealTimers();

        // In-flight abort rejects with signal reason and ignores late resolution.
        const aborting = new AbortController();
        const pending = deferred<boolean>();
        contains.mockReturnValueOnce(pending.promise);
        const abortedPromise = safariMod.hasSafariOriginAccess('https://api.deepseek.com/v1', {signal: aborting.signal});
        aborting.abort(new Error('cancelled-in-flight'));
        await expect(abortedPromise).rejects.toThrow('cancelled-in-flight');
        pending.resolve(true);
        await Promise.resolve();
    });

    it('invokes browser.permissions.request synchronously to preserve WebKit click gesture', async () => {
        const request = vi.fn();
        const chromeMod = await loadPermissionsModule('chrome', {permissions: {request}});
        expect(await chromeMod.requestSafariOriginAccess('invalid')).toBe(false);
        expect(await chromeMod.requestSafariOriginAccess('https://example.com')).toBe(true);
        expect(request).not.toHaveBeenCalled();

        const noApiMod = await loadPermissionsModule('safari', {});
        expect(await noApiMod.requestSafariOriginAccess('https://example.com')).toBe(false);

        const safariMod = await loadPermissionsModule('safari', {permissions: {request}});
        const gate = deferred<boolean>();
        request.mockReturnValueOnce(gate.promise);
        const pending = safariMod.requestSafariOriginAccess('https://example.com/path');
        // Must have been called synchronously before any microtask!
        expect(request).toHaveBeenCalledTimes(1);
        expect(request).toHaveBeenCalledWith({origins: ['https://example.com/*']});
        gate.resolve(true);
        expect(await pending).toBe(true);

        request.mockResolvedValueOnce(false);
        expect(await safariMod.requestSafariOriginAccess('https://example.com')).toBe(false);

        request.mockRejectedValueOnce(new Error('rejected'));
        expect(await safariMod.requestSafariOriginAccess('https://example.com')).toBe(false);

        request.mockImplementationOnce(() => {
            throw new Error('sync throw');
        });
        expect(await safariMod.requestSafariOriginAccess('https://example.com')).toBe(false);
    });

    it('subscribes to Safari origin permission changes and cleans up safely', async () => {
        const chromeMod = await loadPermissionsModule('chrome', {});
        expect(chromeMod.subscribeSafariOriginAccessChanges(vi.fn())()).toBeUndefined();

        const noPermMod = await loadPermissionsModule('safari', {});
        expect(noPermMod.subscribeSafariOriginAccessChanges(vi.fn())()).toBeUndefined();

        const addedListeners: Array<(details: {origins?: string[]}) => void> = [];
        const removedListeners: Array<(details: {origins?: string[]}) => void> = [];
        const mockPermissions = {
            onAdded: {
                addListener: vi.fn((fn: (details: {origins?: string[]}) => void) => addedListeners.push(fn)),
                removeListener: vi.fn((fn: (details: {origins?: string[]}) => void) => {
                    const idx = addedListeners.indexOf(fn);
                    if (idx >= 0) addedListeners.splice(idx, 1);
                }),
            },
            onRemoved: {
                addListener: vi.fn((fn: (details: {origins?: string[]}) => void) => removedListeners.push(fn)),
                removeListener: vi.fn(() => {
                    throw new Error('context already invalidated');
                }),
            },
        };
        const safariMod = await loadPermissionsModule('safari', {permissions: mockPermissions});
        const events: string[] = [];
        const unsubscribe = safariMod.subscribeSafariOriginAccessChanges(change => events.push(change));
        addedListeners[0]({origins: []});
        addedListeners[0]({origins: ['https://example.com/*']});
        removedListeners[0]({origins: ['https://example.com/*']});
        expect(events).toEqual(['added', 'removed']);
        const staleCallback = removedListeners[0];
        unsubscribe();
        staleCallback({origins: ['https://example.com/*']});
        expect(events).toEqual(['added', 'removed']);

        // Handles missing event or addListener throwing cleanly.
        const flakyMod = await loadPermissionsModule('safari', {
            permissions: {
                onAdded: {
                    addListener: () => {
                        throw new Error('unsupported');
                    },
                    removeListener: vi.fn(),
                },
                onRemoved: {},
            },
        });
        const stopFlaky = flakyMod.subscribeSafariOriginAccessChanges(vi.fn());
        expect(stopFlaky()).toBeUndefined();
    });
});

describe('safariPermissions modular i18n catalog', () => {
    it('provides complete, consistent 8-locale messages wired into UI bundles and excluded from userscript', () => {
        const expectedKeys = Object.keys(safariPermissionsChineseMessages).sort();
        expect(expectedKeys.length).toBeGreaterThanOrEqual(9);
        const placeholderParams = (value: string) => [...value.matchAll(/\{(\w+)\}/gu)].map(m => m[1]).sort();

        for (const {value: locale} of UI_LANGUAGE_OPTIONS) {
            const catalog = safariPermissionsMessages[locale];
            expect(Object.keys(catalog).sort(), locale).toEqual(expectedKeys);
            const bundle: Readonly<Record<string, string>> = locale === 'zh-CN' ? zhCNMessages : UI_LANGUAGE_BUNDLES[locale].messages;
            for (const key of expectedKeys) {
                expect(catalog[key as keyof typeof catalog].trim(), `${locale}:${key}`).not.toBe('');
                expect(placeholderParams(catalog[key as keyof typeof catalog]), `${locale}:${key}`).toEqual(
                    placeholderParams(safariPermissionsChineseMessages[key as keyof typeof safariPermissionsChineseMessages]),
                );
                expect(bundle[key], `bundle ${locale}:${key}`).toBe(catalog[key as keyof typeof catalog]);
            }
        }
        const projected = userscriptMessages(zhCNMessages);
        for (const key of expectedKeys) {
            expect(Object.hasOwn(projected, key)).toBe(false);
        }
    });
});

function createDomRenderer(doc: Document, events: Map<Element, Record<string, (...args: unknown[]) => void>>) {
    return vue.createRenderer({
        patchProp(el: any, key: string, _before: unknown, value: any) {
            const handlers = events.get(el) ?? {};
            events.set(el, handlers);
            if (/^on[A-Z]/u.test(key)) {
                handlers[key] = value;
                return;
            }
            if (key === 'style' && value && typeof value === 'object') {
                el.setAttribute('style', Object.entries(value).map(([k, v]) => `${k}:${v}`).join(';'));
                return;
            }
            if (value === false || value === undefined || value === null) el.removeAttribute(key);
            else el.setAttribute(key, String(value));
        },
        insert: (child: any, parent: any, anchor?: any) => parent.insertBefore(child, anchor ?? null),
        remove: (child: any) => child.parentNode?.removeChild(child),
        createElement: (tag: string) => doc.createElement(tag) as any,
        createText: (text: string) => doc.createTextNode(text) as any,
        createComment: (text: string) => doc.createComment(text) as any,
        setText: (node: any, text: string) => { node.nodeValue = text; },
        setElementText: (el: any, text: string) => { el.textContent = text; },
        parentNode: (node: any) => node.parentNode,
        nextSibling: (node: any) => node.nextSibling,
        querySelector: (selector: string) => doc.querySelector(selector) as any,
        setScopeId() {},
        cloneNode: (node: any) => node.cloneNode(true),
        insertStaticContent: (content: string, parent: any, anchor: any) => {
            const box = doc.createElement('div');
            box.innerHTML = content;
            const nodes = [...box.childNodes];
            for (const node of nodes) parent.insertBefore(node, anchor ?? null);
            return [nodes[0] as any, nodes.at(-1) as any];
        },
    });
}

describe('Safari UI cleanup: EdgeAiResourceHub and ServiceConfiguration', () => {
    it('hides chrome-builtin hardware badge in EdgeAiResourceHub on Safari while keeping it on Chrome', async () => {
        const snapshot: EdgeResourceHubSnapshot = {
            generatedAt: 1000,
            hardware: {
                webgpu: true,
                webgpuF16: true,
                wasmSimd: true,
                wasmJspi: false,
                wasmMemory64: false,
                sharedArrayBuffer: false,
                hardwareConcurrency: 8,
                deviceMemoryGb: 16,
                recommendedThreads: 4,
                browserTranslationApi: false,
                probedAt: 1000,
            },
            storage: {
                quotaBytes: 1_000_000_000,
                usageBytes: 100_000_000,
                availableBytes: 900_000_000,
                edgeUsedBytes: 0,
                byEngine: {'local-translation': 0, 'local-ocr': 0, 'local-tts': 0, 'local-asr': 0, 'information-highlight': 0},
                ratio: 0.1,
            },
            preference: 'auto',
            customMirrorUrl: '',
            mirrors: [],
            items: [],
        };

        async function mountHub(browserName: 'safari' | 'chrome') {
            vi.resetModules();
            const dom = parseHTML('<!doctype html><html><body><div id="app"></div></body></html>');
            const doc = dom.document as unknown as Document;
            const events = new Map<Element, Record<string, (...args: unknown[]) => void>>();
            vi.doMock('webextension-polyfill', () => ({
                default: {runtime: {sendMessage: vi.fn().mockResolvedValue({success: true, snapshot})}},
            }));
            vi.doMock('@/src/platform/browser/capabilities', () => ({
                browserCapabilities: {browser: browserName, manifestVersion: browserName === 'safari' ? 2 : 3},
            }));
            vi.doMock('@/src/ui/i18n', () => ({
                useUiI18n: () => ({t: (key: string) => key}),
            }));
            const {default: EdgeAiResourceHub} = await import('@/src/features/settings/ui/EdgeAiResourceHub.vue');
            const host = doc.querySelector('#app')!;
            const app = createDomRenderer(doc, events).createApp(EdgeAiResourceHub);
            app.component('ElButton', vue.defineComponent({
                name: 'ElButton',
                setup(_, {attrs, slots}) { return () => vue.h('button', attrs, slots.default?.()); },
            }));
            app.mount(host as any);
            await settle();
            const hasChromeBuiltin = host.querySelector('[data-hw-badge="chrome-builtin"]') !== null;
            const hasWebgpu = host.querySelector('[data-hw-badge="webgpu"]') !== null;
            app.unmount();
            return {hasChromeBuiltin, hasWebgpu};
        }

        const safariResult = await mountHub('safari');
        expect(safariResult.hasWebgpu).toBe(true);
        expect(safariResult.hasChromeBuiltin).toBe(false);

        const chromeResult = await mountHub('chrome');
        expect(chromeResult.hasWebgpu).toBe(true);
        expect(chromeResult.hasChromeBuiltin).toBe(true);
    });

    it('shows inline Safari API host permission grant button in ServiceConfiguration and invokes request synchronously', async () => {
        vi.resetModules();
        const dom = parseHTML('<!doctype html><html><body><div id="app"></div></body></html>');
        const doc = dom.document as unknown as Document;
        const events = new Map<Element, Record<string, (...args: unknown[]) => void>>();

        const hasAccess = vi.fn().mockResolvedValue('missing');
        const requestAccess = vi.fn();
        let onPermissionChange: ((change: 'added' | 'removed') => void) | undefined;
        const unsubscribeSpy = vi.fn();

        vi.doMock('@/src/platform/browser/capabilities', () => ({
            browserCapabilities: {browser: 'safari', manifestVersion: 2},
        }));
        vi.doMock('@/src/platform/browser/safariSitePermissions', async importOriginal => {
            const actual = await importOriginal<typeof import('@/src/platform/browser/safariSitePermissions')>();
            return {
                ...actual,
                hasSafariOriginAccess: hasAccess,
                requestSafariOriginAccess: requestAccess,
                subscribeSafariOriginAccessChanges: (listener: (change: 'added' | 'removed') => void) => {
                    onPermissionChange = listener;
                    return unsubscribeSpy;
                },
            };
        });
        vi.doMock('@/src/platform/browser/freeProviderPermissions', () => ({readFreePoolAccess: vi.fn()}));
        vi.doMock('webextension-polyfill', () => ({default: {runtime: {sendMessage: vi.fn()}}}));
        vi.doMock('@/src/services/config/store', () => ({
            waitForConfigPersistenceQueue: vi.fn().mockResolvedValue(undefined),
            requestConfigSave: vi.fn().mockResolvedValue(undefined),
        }));
        vi.doMock('@/src/ui/i18n', () => ({
            useUiI18n: () => ({
                language: vue.ref('zh-CN'),
                t: (key: string, params?: Record<string, unknown>) => params ? `${key}:${JSON.stringify(params)}` : key,
                translateLegacy: (text: string) => text,
            }),
        }));
        vi.doMock('@/src/platform/chatgpt-plan/buildMode', () => ({chatGPTPlanDevelopmentEnabled: false}));
        vi.doMock('element-plus', () => ({
            ElMessage: {success: vi.fn()},
            ElTabs: vue.defineComponent({name: 'ElTabs', setup(_, {slots}) { return () => vue.h('div', slots.default?.()); }}),
            ElTabPane: vue.defineComponent({name: 'ElTabPane', setup(_, {slots}) { return () => vue.h('div', slots.default?.()); }}),
        }));
        vi.doMock('element-plus/es/components/tabs/style/css', () => ({}));
        vi.doMock('@/src/features/settings/ui/components/FieldHelp.vue', () => ({default: {render: () => null}}));
        vi.doMock('@/src/features/settings/ui/components/SegmentedControl.vue', () => ({default: {render: () => null}}));
        vi.doMock('@/src/ui/components/DownloadProgress.vue', () => ({default: {render: () => null}}));
        vi.doMock('@/src/features/settings/ui/services/PromptTemplateEditor.vue', () => ({default: {render: () => null}}));
        vi.doMock('@/src/features/settings/ui/services/FreeTranslationSettings.vue', () => ({default: {render: () => null}}));
        vi.doMock('@/src/features/settings/ui/services/ApiKeyList.vue', () => ({default: {render: () => null}}));
        vi.doMock('@/src/features/settings/ui/services/ModelVisionSettings.vue', () => ({default: {render: () => null}}));
        vi.doMock('@/src/features/settings/ui/services/RequestLimitSettings.vue', () => ({default: {render: () => null}}));
        vi.doMock('@/src/features/settings/ui/services/RequestHeaderSettings.vue', () => ({default: {render: () => null}}));
        vi.doMock('@/src/features/settings/ui/services/CompositeTranslationSettings.vue', () => ({default: {render: () => null}}));
        vi.doMock('@/src/features/settings/ui/services/ServiceRepairReturn.vue', () => ({default: {render: () => null}}));

        const {default: ServiceConfiguration} = await import('@/src/features/settings/ui/services/ServiceConfiguration.vue');

        const config = vue.reactive(new Config());
        config.apiKeys.deepseek = ['test-key'];
        config.token.deepseek = 'test-key';
        const state = vue.reactive({
            service: services.deepseek,
            active: true,
            customProvider: undefined as {id: string; name: string; endpoint: string; models: string[]} | undefined,
        });

        const host = doc.querySelector('#app')!;
        const app = createDomRenderer(doc, events).createApp(vue.defineComponent({
            setup() {
                return () => vue.h(ServiceConfiguration, {
                    config,
                    service: state.service,
                    selectedModelThinking: 'auto',
                    compute: {showAI: true, showToken: true, showModel: true, showProxy: true, requireApiKey: true, showCustomOpenAI: Boolean(state.customProvider)},
                    options,
                    isValidAzureEndpoint: () => true,
                    customProvider: state.customProvider,
                    active: state.active,
                });
            },
        }));
        for (const name of ['ElInput', 'ElSelect', 'ElOption', 'ElSwitch', 'ElButton', 'ElDialog']) {
            app.component(name, vue.defineComponent({name, render: () => null}));
        }
        app.mount(host as any);
        await settle();

        expect(hasAccess).toHaveBeenCalledWith('https://api.deepseek.com/*', expect.objectContaining({signal: expect.any(AbortSignal)}));
        const banner = host.querySelector('[data-testid="safari-service-permission"]');
        expect(banner).not.toBeNull();
        expect(banner?.textContent).toContain('api.deepseek.com');

        // Clicking grant button must call requestSafariOriginAccess synchronously!
        const gate = deferred<boolean>();
        requestAccess.mockReturnValueOnce(gate.promise);
        hasAccess.mockResolvedValueOnce('granted');
        const grantBtn = host.querySelector('[data-testid="safari-service-permission-grant"]')!;
        const granting = events.get(grantBtn)?.onClick?.();
        expect(requestAccess).toHaveBeenCalledTimes(1);
        expect(requestAccess).toHaveBeenCalledWith('https://api.deepseek.com/*');
        gate.resolve(true);
        await granting;
        await settle();
        expect(host.querySelector('[data-testid="safari-service-permission"]')).toBeNull();

        // Switching to custom OpenAI endpoint checks its origin and handles denial.
        hasAccess.mockResolvedValueOnce('missing');
        state.customProvider = {id: 'custom-1', name: 'My API', endpoint: 'https://llm.custom.example:8443/v1/chat/completions', models: ['m1']};
        state.service = 'custom-1';
        await settle();
        expect(hasAccess).toHaveBeenLastCalledWith('https://llm.custom.example/*', expect.anything());
        requestAccess.mockResolvedValueOnce(false);
        const customGrantBtn = host.querySelector('[data-testid="safari-service-permission-grant"]')!;
        await events.get(customGrantBtn)?.onClick?.();
        await settle();
        expect(host.querySelector('[data-testid="safari-service-permission"]')?.textContent).toContain('safari.permissions.accessDenied');

        // External permission change event refreshes status and hides banner when granted.
        hasAccess.mockResolvedValueOnce('granted');
        onPermissionChange?.('added');
        await settle();
        expect(host.querySelector('[data-testid="safari-service-permission"]')).toBeNull();

        app.unmount();
        expect(unsubscribeSpy).toHaveBeenCalled();
    });

    it('ensures Safari WebKit primary translate button uses appearance:none with explicit background-color and hides closed UiSelect caret', () => {
        const popupCss = readFileSync(resolve(process.cwd(), 'src/app/popup/popup.css'), 'utf8');
        const craftBaseCss = readFileSync(resolve(process.cwd(), 'src/ui/styles/interface-skins/popup-skins-base.css'), 'utf8');
        const uiSelectVue = readFileSync(resolve(process.cwd(), 'src/ui/components/UiSelect.vue'), 'utf8');

        const translateButtonBlock = popupCss.match(/\.translate-button\s*\{[^}]*\}/u)?.[0] ?? '';
        expect(translateButtonBlock).toContain('-webkit-appearance: none');
        expect(translateButtonBlock).toContain('appearance: none');
        expect(translateButtonBlock).toContain('background-color: var(--fr-color-brand-action');
        expect(translateButtonBlock).toContain('background-image: var(--fr-color-brand-action-gradient)');
        expect(translateButtonBlock).not.toMatch(/transition:[^;]*\bbackground\s+var\(/u);

        const craftButtonBlock = craftBaseCss.match(/\.translate-button,\s*\.popup-skin-scope[^}]*\.preview-action\s*\{[^}]*\}/u)?.[0] ?? '';
        expect(craftButtonBlock).toContain('-webkit-appearance: none');
        expect(craftButtonBlock).toContain('appearance: none');

        expect(uiSelectVue).toContain('fluentread-select--menu-open');
        expect(uiSelectVue).toContain('.fluentread-select:not(.fluentread-select--menu-open) .el-select__input { caret-color: transparent; }');
    });
});
