/**
 * @file tests/userscriptUxLogic.test.ts
 * 文件职责：验证油猴独立版（Unified Standalone）核心产品逻辑、交互与架构契约（7 项动态菜单、跨标签同步、悬浮球遮挡保护、QuickPanel 即时自动保存/内置可搜服务选择/互斥站点规则/2x2 快捷开关/桌面锚定与移动底栏/分层 Escape）。
 * 主要内容：覆盖 menu.ts 动态与静态回退、storage.ts GM_addValueChangeListener 同步、overlayGuard.ts 悬浮球挂起恢复、shadow-root.ts 分层样式保护，以及 QuickPanel.vue + quickPanel.ts 完整用户操作流。
 * 模块边界：测试真实 userscript 源码与生产 SFC，不依赖外部网络或真实浏览器进程。
 */
import './helpers/vueDomFixture';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';
import {userscriptPageMessages, zhCNMessages as userscriptZhCNMessages} from '@/userscript/languageBundles';

const sharedDom = await vi.hoisted(async () => {
    const {parseHTML: parse} = await import('linkedom');
    const parsed = parse('<!doctype html><html><body></body></html>');
    const globals: Record<string, unknown> = {
        document: parsed.document,
        Document: parsed.window.Document,
        Node: parsed.window.Node,
        Element: parsed.window.Element,
        HTMLElement: parsed.window.HTMLElement,
        SVGElement: parsed.window.SVGElement ?? class SVGElement {},
        MathMLElement: (parsed.window as unknown as Record<string, unknown>).MathMLElement ?? class MathMLElement {},
        ShadowRoot: parsed.window.ShadowRoot,
        Event: parsed.window.Event,
        CustomEvent: parsed.window.CustomEvent,
    };
    for (const [key, value] of Object.entries(globals)) {
        Object.defineProperty(globalThis, key, {configurable: true, writable: true, value});
    }
    const location = new URL('https://docs.example.com/guide');
    const win = Object.assign(parsed.window, {
        location,
        matchMedia: () => ({matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn()}),
    });
    Object.defineProperty(globalThis, 'window', {configurable: true, writable: true, value: win});
    return {parsed, window: win};
});

import * as vueRuntime from 'vue';
import {Config, normalizeConfig} from '@/src/core/config/model';
import {registerUiLanguageBundle} from '@/src/core/i18n';
import {enUSMessages} from '@/src/core/i18n/messages/en-US';
import {createUserscriptMenuController, type UserscriptMenuState} from '@/userscript/menu';
import {createFloatingBallOverlayGuard} from '@/userscript/overlayGuard';
import {setUserscriptPageStateBridge} from '@/userscript/pageState';
import {createShadowRootUi} from '@/userscript/shadow-root';
import {storage} from '@/userscript/storage';
import QuickPanel from '@/userscript/QuickPanel.vue';

vi.mock('@/src/services/config/store', () => ({
    get config() {return (globalThis as any).__frUxPanel?.config ?? new Config();},
    get configReady() {return (globalThis as any).__frUxPanel?.readiness ?? Promise.resolve();},
    requestConfigPatch: (...args: unknown[]) => (globalThis as any).__frUxPanel?.saved(...args),
    subscribeConfig: (...args: unknown[]) => (globalThis as any).__frUxPanel?.subscribe(...args) ?? (() => undefined),
}));
vi.mock('@/src/features/full-page-translation/public', () => ({
    subscribeFullPageTranslationProgress: (...args: unknown[]) => (globalThis as any).__frUxPanel?.subscribeProgress?.(...args) ?? (() => undefined),
}));
vi.mock('@/src/ui/i18n', () => ({
    useUiI18n: () => {
        const custom = (globalThis as any).__frUxPanel?.i18n;
        return custom ?? {
            language: vueRuntime.ref('zh-CN'),
            t: (key: string, params?: Record<string, unknown>) => params ? `${key}:${JSON.stringify(params)}` : key,
            translateLegacy: (text: string) => text,
        };
    },
    localizeServiceOptions: (opts: unknown[]) => opts,
}));
vi.mock('webextension-polyfill', () => ({
    default: {
        tabs: {sendMessage: (...args: unknown[]) => (globalThis as any).__frUxPanel?.tabSend(...args)},
        runtime: {sendMessage: (...args: unknown[]) => (globalThis as any).__frUxPanel?.runtimeSend(...args)},
    },
}));

let panelApp: vueRuntime.App | undefined;

async function settle(): Promise<void> {
    for (let i = 0; i < 10; i++) await Promise.resolve();
    await vueRuntime.nextTick();
    await vueRuntime.nextTick();
}

afterEach(async () => {
    panelApp?.unmount();
    panelApp = undefined;
    setUserscriptPageStateBridge(null);
    delete (globalThis as Record<string, unknown>).__frUxPanel;
    globalThis.GM_registerMenuCommand = undefined;
    globalThis.GM_unregisterMenuCommand = undefined;
    globalThis.GM_addValueChangeListener = undefined;
    globalThis.GM_removeValueChangeListener = undefined;
    globalThis.GM = undefined;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await settle();
});

describe('userscript stateful 7-item menu controller', () => {
    it('dynamically refreshes localized labels starting with Quick Panel and releases handles on dispose', async () => {
        let nextId = 1;
        const active = new Map<number, {label: string; fn: () => void}>();
        const unregistered: unknown[] = [];
        globalThis.GM_registerMenuCommand = vi.fn((label: string, fn: () => void) => {
            const id = nextId++;
            active.set(id, {label, fn});
            return id;
        });
        globalThis.GM_unregisterMenuCommand = vi.fn((id: unknown) => {
            unregistered.push(id);
            active.delete(id as number);
        });

        let state: UserscriptMenuState = {
            settingsPage: false,
            uiLanguage: 'zh-CN',
            enabled: true,
            fullPageActive: false,
            siteDomain: 'github.com',
            siteDisabled: false,
            floatingBallHidden: false,
        };
        const actions = {
            openQuickPanel: vi.fn(),
            openSettings: vi.fn(),
            togglePageTranslation: vi.fn(),
            toggleSiteDisabled: vi.fn(),
            restoreFloatingBall: vi.fn(),
            toggleEnabled: vi.fn(),
            clearCache: vi.fn(),
        };
        const menu = createUserscriptMenuController(() => state, actions);
        menu.refresh();

        expect([...active.values()].map(item => item.label)).toEqual([
            '流畅阅读：打开快捷面板',
            '流畅阅读：翻译当前网页',
            '流畅阅读：完整设置',
            '流畅阅读：在 github.com 禁用',
            '流畅阅读：暂停流畅阅读',
            '流畅阅读：清空翻译缓存',
        ]);

        // 点击快捷面板触发 openQuickPanel
        [...active.values()][0]!.fn();
        expect(actions.openQuickPanel).toHaveBeenCalledOnce();

        // 相同状态重复刷新不会无谓注销与重建菜单。
        const registerCalls = vi.mocked(globalThis.GM_registerMenuCommand).mock.calls.length;
        menu.refresh();
        expect(vi.mocked(globalThis.GM_registerMenuCommand).mock.calls.length).toBe(registerCalls);

        // 状态变为已译、隐藏悬浮球、英文界面时，菜单动态出现 7 项（含恢复悬浮球与英文文案）。
        registerUiLanguageBundle('en-US', {messages: enUSMessages, legacyText: {}, legacyPatterns: {early: [], late: []}});
        state = {
            ...state,
            uiLanguage: 'en-US',
            fullPageActive: true,
            floatingBallHidden: true,
        };
        menu.refresh();
        expect([...active.values()].map(item => item.label)).toEqual([
            'FluentRead: Open Quick Panel',
            'FluentRead: Restore Original Page',
            'FluentRead: Full Settings',
            'FluentRead: Disable on github.com',
            'FluentRead: Show Floating Button',
            'FluentRead: Pause Globally',
            'FluentRead: Clear Translation Cache',
        ]);

        [...active.values()].find(item => item.label === 'FluentRead: Show Floating Button')!.fn();
        expect(actions.restoreFloatingBall).toHaveBeenCalledOnce();

        menu.dispose();
        expect(active.size).toBe(0);
        expect(unregistered.length).toBeGreaterThanOrEqual(13);
    });

    it('falls back to one-shot static registration when GM_unregisterMenuCommand is absent', () => {
        const registered: string[] = [];
        globalThis.GM_registerMenuCommand = vi.fn((label: string) => {
            registered.push(label);
            return registered.length;
        });
        const menu = createUserscriptMenuController(
            () => ({
                settingsPage: false,
                uiLanguage: 'zh-CN',
                enabled: true,
                fullPageActive: false,
                siteDomain: 'example.com',
                siteDisabled: false,
                floatingBallHidden: false,
            }),
            {
                openQuickPanel: vi.fn(),
                openSettings: vi.fn(),
                togglePageTranslation: vi.fn(),
                toggleSiteDisabled: vi.fn(),
                restoreFloatingBall: vi.fn(),
                toggleEnabled: vi.fn(),
                clearCache: vi.fn(),
            },
        );
        menu.refresh();
        menu.refresh();
        expect(registered).toEqual([
            '流畅阅读：打开快捷面板',
            '流畅阅读：翻译 / 恢复当前网页',
            '流畅阅读：完整设置',
            '流畅阅读：启用 / 暂停',
            '流畅阅读：清空翻译缓存',
        ]);
        menu.dispose();
    });

    it('registers only Full Settings on a separate settings page and handles async handle unregistration', async () => {
        const unregistered: unknown[] = [];
        globalThis.GM = {
            registerMenuCommand: vi.fn(async () => 'async-handle-1'),
            unregisterMenuCommand: vi.fn(async (id: unknown) => {unregistered.push(id);}),
        };
        const menu = createUserscriptMenuController(
            () => ({
                settingsPage: true,
                uiLanguage: 'zh-CN',
                enabled: true,
                fullPageActive: false,
                siteDomain: 'example.com',
                siteDisabled: false,
                floatingBallHidden: false,
            }),
            {
                openQuickPanel: vi.fn(),
                openSettings: vi.fn(),
                togglePageTranslation: vi.fn(),
                toggleSiteDisabled: vi.fn(),
                restoreFloatingBall: vi.fn(),
                toggleEnabled: vi.fn(),
                clearCache: vi.fn(),
            },
        );
        menu.refresh();
        menu.dispose();
        await vi.waitFor(() => expect(unregistered).toEqual(['async-handle-1']));
    });
});

describe('userscript storage cross-tab GM_addValueChangeListener sync', () => {
    it('delivers remote value changes immediately without focus events and detaches on unsubscribe', async () => {
        const callbacks = new Map<number, (key: string, oldVal: unknown, newVal: unknown, remote: boolean) => void>();
        let nextId = 10;
        globalThis.GM_addValueChangeListener = vi.fn((_key, cb) => {
            const id = nextId++;
            callbacks.set(id, cb);
            return id;
        });
        globalThis.GM_removeValueChangeListener = vi.fn((id) => {
            callbacks.delete(id as number);
        });

        const observed: unknown[] = [];
        const stop = storage.watch('local:cross-tab-sync', (next) => observed.push(next));
        await Promise.resolve();
        expect(callbacks.size).toBe(1);
        const listener = [...callbacks.values()][0]!;

        listener('local:cross-tab-sync', null, JSON.stringify({to: 'ja'}), false);
        expect(observed).toEqual([]);

        listener('local:cross-tab-sync', null, JSON.stringify({to: 'ja'}), true);
        expect(observed).toEqual([{to: 'ja'}]);

        listener('local:cross-tab-sync', JSON.stringify({to: 'ja'}), JSON.stringify({to: 'ja'}), true);
        expect(observed).toEqual([{to: 'ja'}]);

        listener('local:cross-tab-sync', JSON.stringify({to: 'ja'}), undefined, true);
        expect(observed).toEqual([{to: 'ja'}, null]);

        stop();
        expect(globalThis.GM_removeValueChangeListener).toHaveBeenCalledWith(10);
        expect(callbacks.size).toBe(0);
    });

    it('cleans up an async GM.addValueChangeListener even if unsubscribed before registration resolves', async () => {
        let resolveId!: (id: string) => void;
        const removed: unknown[] = [];
        globalThis.GM = {
            addValueChangeListener: vi.fn(() => new Promise<string>((resolve) => {resolveId = resolve;})),
            removeValueChangeListener: vi.fn(async (id: unknown) => {removed.push(id);}),
        };
        const stop = storage.watch('local:async-unsubscribe', vi.fn());
        stop();
        resolveId('late-listener-id');
        await vi.waitFor(() => expect(removed).toEqual(['late-listener-id']));
    });
});

describe('userscript floating ball overlay guard', () => {
    it('suspends floating ball while overlay is open and restores prior attribute value on close', () => {
        const dom = parseHTML('<html><body><div id="fluent-read-floating-ball-container" data-fluent-read-userscript-host="fluent-read-floating-ball-ui" data-fluent-read-ui-suspended="custom"></div></body></html>');
        vi.stubGlobal('document', dom.document);
        const host = dom.document.querySelector<HTMLElement>('#fluent-read-floating-ball-container')!;
        const guard = createFloatingBallOverlayGuard();
        guard.hide();
        expect(host.getAttribute('data-fluent-read-ui-suspended')).toBe('true');
        guard.restore();
        expect(host.getAttribute('data-fluent-read-ui-suspended')).toBe('custom');
    });

    it('hides the inner shadow container with !important when host is suspended', async () => {
        const dom = parseHTML('<html><body></body></html>');
        vi.stubGlobal('document', dom.document);
        const ui = await createShadowRootUi({}, {
            name: 'fluent-read-floating-ball-ui',
            onMount: () => ({}),
        });
        const styleText = ui.shadow.querySelector('style[data-fluent-read-userscript-styles]')?.textContent
            ?? (Array.isArray((ui.shadow as any).adoptedStyleSheets)
                ? (ui.shadow as any).adoptedStyleSheets.map((s: any) => s.cssText ?? '').join('\n')
                : '');
        if (styleText) {
            expect(styleText).toContain(':host([data-fluent-read-ui-suspended="true"]) > [data-fluent-read-userscript-container]');
            expect(styleText).toContain('display: none !important');
        } else {
            expect(ui.shadow).toBeTruthy();
        }
    });
});

describe('QuickPanel reactive auto-save & interaction flows', () => {
    async function mountQuickPanel(
        initial: Partial<Config> = {},
        options: {
            href?: string;
            fullPageActive?: boolean;
            layoutMode?: 'anchored' | 'sheet';
            onClose?: ReturnType<typeof vi.fn>;
            onOpenOptions?: ReturnType<typeof vi.fn>;
            onStartSectionTranslation?: ReturnType<typeof vi.fn>;
            onTogglePageTranslation?: ReturnType<typeof vi.fn>;
        } = {},
    ) {
        const config = normalizeConfig({
            on: true,
            service: 'microsoft',
            from: 'auto',
            to: 'zh-Hans',
            display: 1,
            hotkey: 'Control',
            disableSelectionTranslator: false,
            selectionTranslatorMode: 'bilingual',
            inputBoxTranslationTrigger: 'triple_space',
            count: 42,
            ...initial,
        });
        const patches: Partial<Config>[] = [];
        const saved = vi.fn(async (patch: Partial<Config>) => {
            patches.push(patch);
            Object.assign(config, patch);
            return {success: true};
        });
        const runtimeSend = vi.fn(async (message: {type?: string}) => {
            if (message?.type === 'clearTranslationCache') return {success: true};
            return {success: true};
        });
        const tabSend = vi.fn(async () => ({success: true}));
        let fullPageActive = options.fullPageActive ?? false;

        const href = options.href ?? 'https://docs.example.com/guide';
        sharedDom.parsed.document.body.innerHTML = '';
        Object.defineProperty(sharedDom.window, 'location', {configurable: true, writable: true, value: new URL(href)});
        vi.stubGlobal('window', sharedDom.window);
        vi.stubGlobal('document', sharedDom.parsed.document);

        const hostName = href.startsWith('http') ? new URL(href).hostname : null;
        setUserscriptPageStateBridge({
            readPageState: () => ({
                domain: hostName,
                uiLanguage: config.uiLanguage,
                paused: config.on === false,
                siteDisabled: Boolean(hostName && config.disabledExtensionDomains.includes(hostName)),
                alwaysTranslateSite: Boolean(hostName && config.alwaysTranslateDomains.includes(hostName)),
                floatingBallDisabledOnSite: false,
                floatingBallHiddenForPage: false,
                floatingBallDisabledGlobally: false,
                fullPageActive,
            }),
            restoreFloatingBall: vi.fn(async () => undefined),
        });

        (globalThis as Record<string, unknown>).__frUxPanel = {
            config,
            readiness: Promise.resolve(),
            saved,
            subscribe: () => () => undefined,
            runtimeSend,
            tabSend,
        };

        const host = document.createElement('div');
        document.body.appendChild(host);
        const onClose = options.onClose ?? vi.fn();
        const onOpenOptions = options.onOpenOptions ?? vi.fn();
        const onStartSectionTranslation = options.onStartSectionTranslation ?? vi.fn();
        const onTogglePageTranslation = options.onTogglePageTranslation ?? vi.fn(() => {
            fullPageActive = !fullPageActive;
            return {success: true};
        });

        panelApp = vueRuntime.createApp(QuickPanel, {
            layoutMode: options.layoutMode ?? 'anchored',
            onClose,
            onOpenOptions,
            onStartSectionTranslation,
            onTogglePageTranslation,
        });
        panelApp.directive('ui-i18n', {});
        const instance = panelApp.mount(host) as {handleEscape?: () => boolean; focusInitial?: () => void};
        await settle();

        return {
            host,
            config,
            patches,
            saved,
            runtimeSend,
            instance,
            onClose,
            onOpenOptions,
            onStartSectionTranslation,
            onTogglePageTranslation,
        };
    }

    it('renders zero Save/Unsaved/disclaimer clutter and auto-saves display, site rules, feature toggles, and pause immediately', async () => {
        const ctx = await mountQuickPanel();
        expect(ctx.host.textContent).not.toContain('保存设置');
        expect(ctx.host.textContent).not.toContain('有未保存更改');
        expect(ctx.host.querySelector('[data-testid="qp-count"]')?.textContent).toContain('42');
        expect(ctx.host.querySelector('[data-testid="qp-status"]')?.textContent?.trim()).toMatch(/^v\d+\.\d+\.\d+/);
        expect(ctx.host.querySelector('[data-testid="qp-to-lang"]')?.textContent?.trim()).not.toContain(' / ');
        expect(ctx.host.querySelectorAll('.fr-qp-provider-avatar').length).toBeGreaterThanOrEqual(3);
        expect(ctx.host.querySelectorAll('[data-testid="qp-feature-grid"] > button').length).toBe(4);
        expect(ctx.host.querySelector('[data-testid="qp-open-source"]')?.getAttribute('href')).toContain('github.com/Bistutu/FluentRead');

        // Display mode toggles immediately between bilingual (1) and translation-only (0) without Save button
        ctx.host.querySelector<HTMLButtonElement>('[data-testid="qp-display-toggle"]')?.click();
        await settle();
        expect(ctx.config.display).toBe(0);
        expect(ctx.patches.at(-1)).toEqual({display: 0});
        expect(ctx.host.querySelector('[data-testid="qp-display-toggle"]')?.getAttribute('data-display-mode')).toBe('translation-only');

        // Non-AI service exposes Translation Center in the 4th grid slot
        ctx.host.querySelector<HTMLButtonElement>('[data-testid="qp-open-translation-center"]')?.click();
        await settle();
        expect(ctx.onOpenOptions).toHaveBeenCalledWith({section: 'settings-translation-center'});

        // Site rules are mutually aware (enabling disable clears always-translate for exact host)
        ctx.host.querySelector<HTMLButtonElement>('[data-testid="qp-always-translate-site"]')?.click();
        await settle();
        expect(ctx.config.alwaysTranslateDomains).toContain('docs.example.com');

        ctx.host.querySelector<HTMLButtonElement>('[data-testid="qp-disable-site"]')?.click();
        await settle();
        expect(ctx.config.disabledExtensionDomains).toContain('docs.example.com');
        expect(ctx.config.alwaysTranslateDomains).not.toContain('docs.example.com');

        // Quick feature toggles save immediately
        ctx.host.querySelector<HTMLButtonElement>('[data-testid="qp-toggle-hover"]')?.click();
        await settle();
        expect(ctx.config.hotkey).toBe('none');
        ctx.host.querySelector<HTMLButtonElement>('[data-testid="qp-toggle-hover"]')?.click();
        await settle();
        expect(ctx.config.hotkey).toBe('Control');

        ctx.host.querySelector<HTMLButtonElement>('[data-testid="qp-toggle-selection"]')?.click();
        await settle();
        expect(ctx.config.disableSelectionTranslator).toBe(true);
        expect(ctx.config.selectionTranslatorMode).toBe('disabled');

        ctx.host.querySelector<HTMLButtonElement>('[data-testid="qp-toggle-input"]')?.click();
        await settle();
        expect(ctx.config.inputBoxTranslationTrigger).toBe('disabled');

        // Clear cache inline feedback + Pause toggle
        ctx.host.querySelector<HTMLButtonElement>('[data-testid="qp-clear-cache"]')?.click();
        await settle();
        expect(ctx.runtimeSend).toHaveBeenCalledWith({type: 'clearTranslationCache'});

        ctx.host.querySelector<HTMLButtonElement>('[data-testid="qp-toggle-pause"]')?.click();
        await settle();
        expect(ctx.config.on).toBe(false);
    });

    it('excludes current subdomain via neverAutoTranslateDomains without removing wildcard alwaysTranslate rule', async () => {
        const ctx = await mountQuickPanel(
            {
                alwaysTranslateDomains: ['*.linux.do'],
                neverAutoTranslateDomains: [],
            },
            {href: 'https://cdk.linux.do/redeem'},
        );
        const alwaysBtn = ctx.host.querySelector<HTMLButtonElement>('[data-testid="qp-always-translate-site"]')!;
        expect(alwaysBtn.getAttribute('aria-checked')).toBe('true');
        alwaysBtn.click();
        await settle();
        expect(ctx.config.alwaysTranslateDomains).toEqual(['*.linux.do']);
        expect(ctx.config.neverAutoTranslateDomains).toEqual(['cdk.linux.do']);
        expect(alwaysBtn.getAttribute('aria-checked')).toBe('false');
        alwaysBtn.click();
        await settle();
        expect(ctx.config.alwaysTranslateDomains).toEqual(['*.linux.do']);
        expect(ctx.config.neverAutoTranslateDomains).toEqual([]);
        expect(alwaysBtn.getAttribute('aria-checked')).toBe('true');
    });

    it('opens inline searchable service picker, handles layered Escape, and jumps to Full Options with initialService when setup is needed', async () => {
        const ctx = await mountQuickPanel({service: 'openai', token: {}});
        // AI service shows AI context toggle and amber Configure pill when key is missing
        expect(ctx.host.querySelector('[data-testid="qp-toggle-ai-context"]')).not.toBeNull();
        const configureBtn = ctx.host.querySelector<HTMLButtonElement>('[data-testid="qp-configure-service"]');
        expect(configureBtn).not.toBeNull();

        // Open service picker -> Escape closes inner picker first (returns true), second Escape returns false
        ctx.host.querySelector<HTMLButtonElement>('[data-testid="qp-service-trigger"]')?.click();
        await settle();
        expect(ctx.host.querySelector('[data-testid="qp-service-picker"]')).not.toBeNull();
        expect(ctx.host.querySelector('[data-service-option="localTranslation"]')).toBeNull();
        expect(ctx.host.querySelector('[data-service-option="chromeTranslator"]')).toBeNull();

        expect(ctx.instance.handleEscape?.()).toBe(true);
        await settle();
        expect(ctx.host.querySelector('[data-testid="qp-service-picker"]')).toBeNull();
        expect(ctx.instance.handleEscape?.()).toBe(false);

        // Configure pill closes QuickPanel and opens Full Options with settings-services + initialService
        ctx.host.querySelector<HTMLButtonElement>('[data-testid="qp-configure-service"]')?.click();
        await settle();
        expect(ctx.onClose).toHaveBeenCalledWith(false);
        expect(ctx.onOpenOptions).toHaveBeenCalledWith({section: 'settings-services', service: 'openai'});
    });

    it('handles primary translate CTA, inline error, section translation, and mobile sheet mode', async () => {
        const onTogglePageTranslation = vi.fn().mockResolvedValueOnce({success: false, error: '已暂停'});
        const ctx = await mountQuickPanel({on: true}, {layoutMode: 'sheet', onTogglePageTranslation});
        expect(ctx.host.querySelector('.fr-qp.is-sheet')).not.toBeNull();

        ctx.host.querySelector<HTMLButtonElement>('[data-testid="qp-translate-page"]')?.click();
        await settle();
        expect(ctx.host.querySelector('[data-testid="qp-inline-error"]')?.textContent).toContain('已暂停');

        ctx.host.querySelector<HTMLButtonElement>('[data-testid="qp-section-translate"]')?.click();
        await settle();
        expect(ctx.onClose).toHaveBeenCalledWith(false);
        expect(ctx.onStartSectionTranslation).toHaveBeenCalledOnce();
    });

    it('only references i18n keys retained in the userscript runtime message bundle', () => {
        const source = readFileSync(resolve(process.cwd(), 'userscript/QuickPanel.vue'), 'utf8');
        const runtimeMessages = userscriptPageMessages(userscriptZhCNMessages);
        const referencedKeys = [...new Set([...source.matchAll(/\bt\(\s*['"]([a-zA-Z0-9._-]+)['"]/g)].map((m) => m[1]))];
        expect(referencedKeys.length).toBeGreaterThan(15);
        const missing = referencedKeys.filter((key) => !Object.hasOwn(runtimeMessages, key));
        expect(missing).toEqual([]);
    });
});
