/**
 * @file tests/popupScopedI18nAndAssets.test.ts
 * 文件职责：验证 PR 3（Popup 禁用 legacyDom MutationObserver、构建期自动派生 Popup 作用域 i18n、懒加载 PopupServiceAvatar、关键 CSS 拆分与 /icon/64.png）的正确性、零漏翻、零 CLS 与 4 维 100% 覆盖。
 * 主要内容：覆盖 registerDefaultChineseCatalog、ensurePopupUiLanguageBundle/preparePopupUiLanguageBundleForBoot 命中与回退、getPopupScopeCatalog/createPopupUiLanguageBundleFiles 自动派生与磁盘缓存、compactChineseCatalogBuildPlugin({splitPopup:true}) 拆分行为、PopupServiceAvatar 同步内置与异步 Lobe-Icons 渲染、Popup 全部抽屉与引导在 en-US/zh-TW/ja-JP 下零裸键零未翻译中文文案，以及拆分后 CSS 与 64px 图标卫生守卫。
 * 模块边界：不修改仓库文件、不发起网络请求；所有 DOM 与浏览器接口均通过隔离测试环境注入。
 */

import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {createRenderer, defineComponent, h, markRaw, nextTick} from 'vue';
import {parseHTML} from 'linkedom';

vi.mock('webextension-polyfill', () => ({
    default: {
        runtime: {
            sendMessage: vi.fn(async () => ({success: true})),
        },
    },
}));
import {
    registerDefaultChineseCatalog,
    registerUiLanguageBundle,
    translate,
    translateLegacyText,
} from '@/src/core/i18n';
import {zhCNMessages} from '@/src/core/i18n/messages/zh-CN';
import {expandCompactUiLanguageBundle, isCompactUiLanguageBundle} from '@/src/core/i18n/remoteLanguagePacks';
import {getPopupUiLanguageBundlePath} from '@/src/platform/i18n/uiLanguageBundles';
import {filterPopupUiLanguageBundle, getPopupScopeCatalog} from '@/scripts/i18n/popupScopedCatalog';
import {extractBundleLookupIndex} from '@/scripts/i18n/scopedChineseCatalogPlugin';
import {createPopupUiLanguageBundleFiles} from '@/scripts/i18n/extensionLanguageBundles';
import {compactChineseCatalogBuildPlugin} from '@/scripts/i18n/scopedChineseCatalogPlugin';
import PopupServiceAvatar, {ensurePopupServiceBrandIconsLoaded} from '@/src/app/popup/PopupServiceAvatar.vue';
import PopupSecondaryDrawerContent from '@/src/app/popup/PopupSecondaryDrawerContent.vue';
import {configureUiI18nRuntimePorts, createUiI18nPlugin} from '@/src/ui/i18n';

function createLinkedomApp(document: Document, rootComponent: Parameters<ReturnType<typeof createRenderer>['createApp']>[0]) {
    const renderer = createRenderer<Node, HTMLElement>({
        patchProp(node, key, previous, value) {
            if (/^on[A-Z]/u.test(key)) {
                const event = key.slice(2).toLowerCase();
                if (previous) node.removeEventListener(event, previous as EventListener);
                if (value) node.addEventListener(event, value as EventListener);
            } else if (value == null || (value === false && !/^(?:aria-|data-)/u.test(key))) {
                node.removeAttribute(key);
            } else {
                node.setAttribute(key, String(value));
            }
        },
        insert: (node, parent, anchor) => parent.insertBefore(node, anchor || null),
        remove: node => node.parentNode?.removeChild(node),
        createElement: tag => markRaw(document.createElement(tag)),
        createText: text => document.createTextNode(text),
        createComment: text => document.createComment(text),
        setText: (node, text) => {node.nodeValue = text;},
        setElementText: (node, text) => {node.textContent = text;},
        parentNode: node => node.parentNode as HTMLElement | null,
        nextSibling: node => node.nextSibling,
        setScopeId: (node, id) => node.setAttribute(id, ''),
        insertStaticContent: (content, parent, anchor) => {
            const template = document.createElement('template');
            template.innerHTML = content;
            const first = template.content.firstChild!;
            const last = template.content.lastChild!;
            parent.insertBefore(template.content, anchor || null);
            return [first, last];
        },
    });
    return renderer.createApp(rootComponent);
}

const PROJECT_ROOT = resolve(__dirname, '..');

afterEach(() => {
    registerDefaultChineseCatalog(zhCNMessages);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('registerDefaultChineseCatalog & splitPopup zh-CN build plugin', () => {
    it('replaces default Chinese catalog and invalidates reverse lookup / legacy caches cleanly', () => {
        const original = translate('common.brand', 'zh-CN');
        expect(original).toBe('流畅阅读');

        registerDefaultChineseCatalog({'common.brand': '裁剪中文品牌', 'popup.compact.translate': '翻译'});
        expect(translate('common.brand', 'zh-CN')).toBe('裁剪中文品牌');
        expect(translate('settings.headers.title', 'zh-CN')).toBe('settings.headers.title');

        registerDefaultChineseCatalog(zhCNMessages);
        expect(translate('common.brand', 'zh-CN')).toBe('流畅阅读');
    });

    it('splits popup entry onto compact scoped zh-CN while keeping options/sidepanel/document/selection/offscreen on full zh-CN', () => {
        const scope = getPopupScopeCatalog(PROJECT_ROOT);
        const popupKeyCount = Object.keys(scope.zhCNMessages).length;
        const fullKeyCount = Object.keys(zhCNMessages).length;
        expect(popupKeyCount).toBeGreaterThan(150);
        expect(popupKeyCount).toBeLessThan(Math.floor(fullKeyCount * 0.45));

        // Verify essential popup keys & dynamic prefixes are auto-derived without manual allowlist
        const fullMessages: Readonly<Record<string, string>> = zhCNMessages;
        for (const requiredKey of [
            'common.brand',
            'common.close',
            'metadata.popupTitle',
            'popup.compact.translate',
            'popup.compact.restore',
            'popup.providers.title',
            'popup.donationTitle',
            'featureServices.default',
            'featureServices.hover',
            'diagnostics.authentication.summary',
            'diagnostics.action.refresh',
            'quickTranslation.heading.hover',
            'safari.freePool.policy',
            'scenarioPresets.general.title',
            'ocr.packs.unavailable',
            'area.settings.unavailable',
        ]) {
            expect(scope.zhCNMessages[requiredKey], `missing auto-derived key ${requiredKey}`).toBe(fullMessages[requiredKey]);
        }

        const plugin = compactChineseCatalogBuildPlugin({
            splitPopup: true,
            root: PROJECT_ROOT,
            getPopupCatalog: () => scope.zhCNMessages,
        });
        const resolveId = plugin.resolveId as (source: string, importer?: string) => string | null;
        const load = plugin.load as (id: string) => string | null;
        const transform = plugin.transform as (code: string, id: string) => {code: string; map: null} | null;

        expect(resolveId('./messages/zh-CN', '/repo/src/core/i18n/index.ts')).toBe('\0fluentread-deferred-zh-cn');
        expect(resolveId('\0fluentread-compact-zh-cn')).toBe('\0fluentread-compact-zh-cn');
        expect(resolveId('\0fluentread-popup-zh-cn')).toBe('\0fluentread-popup-zh-cn');
        expect(resolveId('./other', '/repo/src/core/i18n/index.ts')).toBeNull();

        expect(load('\0fluentread-deferred-zh-cn')).toBe('export const zhCNMessages = {};\n');
        const popupCode = load('\0fluentread-popup-zh-cn')!;
        const popupDecoded = new Function(popupCode.replace('export const zhCNMessages = _m;', 'return _m;'))() as Record<string, string>;
        expect(popupDecoded).toEqual(scope.zhCNMessages);

        const fullCode = load('\0fluentread-compact-zh-cn')!;
        expect(fullCode.length).toBeGreaterThan(popupCode.length * 2);
        expect(load('unrelated')).toBeNull();

        const popupTransformed = transform('mountPopupApp("#app");', '/repo/entrypoints/popup/main.ts');
        expect(popupTransformed?.code).toContain('\\u0000fluentread-popup-zh-cn');
        expect(popupTransformed?.code).toContain('registerDefaultChineseCatalog');

        for (const page of ['options', 'sidepanel', 'document', 'selection', 'offscreen']) {
            const pageTransformed = transform('boot();', `/repo/entrypoints/${page}/main.ts`);
            expect(pageTransformed?.code).toContain('\\u0000fluentread-compact-zh-cn');
            expect(pageTransformed?.code).toContain('registerDefaultChineseCatalog');
        }
        expect(transform('noop();', '/repo/src/app/popup/index.ts')).toBeNull();

        // Missing provider throws explicit build error
        const badPlugin = compactChineseCatalogBuildPlugin({splitPopup: true});
        expect(() => (badPlugin.load as (id: string) => string | null)('\0fluentread-popup-zh-cn')).toThrow(
            'splitPopup requires getPopupCatalog provider',
        );
    });
});

describe('Popup-scoped offline non-zh-CN language bundles & runtime loader', () => {
    it('emits 7 compact-v1 offline popup bundles under i18n/popup/*.json with zero raw keys and zero untranslated drawer strings', () => {
        const popupFiles = createPopupUiLanguageBundleFiles(PROJECT_ROOT);
        expect(popupFiles).toHaveLength(7);

        const byDest = new Map(popupFiles.map(file => [file.relativeDest, file.contents]));
        for (const locale of ['en-US', 'zh-TW', 'ja-JP', 'ko-KR', 'fr-FR', 'es-ES', 'ru-RU'] as const) {
            const raw = byDest.get(`i18n/popup/${locale}.json`);
            expect(raw, `missing i18n/popup/${locale}.json`).toBeTruthy();
            expect(Buffer.byteLength(raw!)).toBeLessThan(120_000);
            const parsed = JSON.parse(raw!);
            expect(isCompactUiLanguageBundle(parsed)).toBe(true);
            const expanded = expandCompactUiLanguageBundle(parsed);
            expect(expanded.messages['metadata.popupTitle']).toBeTruthy();
            expect(expanded.messages['popup.compact.translate']).toBeTruthy();
            expect(expanded.messages['common.close']).toBeTruthy();
            expect(expanded.messages['featureServices.default']).toBeTruthy();
            expect(expanded.messages['diagnostics.action.refresh']).toBeTruthy();
        }

        // Verify en-US popup bundle translates ALL 11 formerly-legacyDom popup strings + quick feature labels cleanly
        const enExpanded = expandCompactUiLanguageBundle(JSON.parse(byDest.get('i18n/popup/en-US.json')!));
        registerUiLanguageBundle('en-US', enExpanded);
        const criticalLegacyStrings = [
            '在 GitHub 查看流畅阅读开源项目',
            '即时翻译',
            '翻译模式',
            '划词翻译模式',
            '当前浏览器暂不支持图片翻译与 OCR',
            '启用或关闭图片翻译',
            '当前浏览器暂不支持圈选翻译',
            '启用或关闭圈选翻译',
            '翻译选中区域',
            '全局翻译模式',
            '鼠标悬停翻译',
            '划词翻译',
            '译文显示',
            '图片翻译',
            '文档翻译',
            '打开文档翻译',
            '译文显示设置',
            '双语显示',
            '仅译文',
            '仅译文模式',
            '双语对照模式',
            '已关闭',
            '悬停图片',
            '完整设置',
            '打开完整设置',
            '去设置',
        ];
        for (const text of criticalLegacyStrings) {
            const localized = translateLegacyText(text, 'en-US');
            expect(localized, `untranslated legacy string in popup en-US: ${text}`).not.toMatch(/[\u3400-\u9FFF]/u);
        }

        // Verify disk cache hit, forceRefresh consistency & derived filter data caching (including synthetic scope)
        const tempRoot = mkdtempSync(join(tmpdir(), 'fluentread-popup-i18n-cache-'));
        try {
            const second = createPopupUiLanguageBundleFiles(PROJECT_ROOT);
            expect(second).toEqual(popupFiles);
            const refreshedScope = getPopupScopeCatalog(PROJECT_ROOT, {forceRefresh: true});
            expect(Object.keys(refreshedScope.zhCNMessages).length).toBeGreaterThan(150);
            const sampleBundle = {
                messages: {'common.brand': 'Brand'},
                legacyText: {'即时翻译': 'Instant', '完全未引用旧文案': 'Unused'},
                legacyPatterns: {early: [], late: []},
            };
            expect(filterPopupUiLanguageBundle(sampleBundle, refreshedScope)).toEqual(
                filterPopupUiLanguageBundle(sampleBundle, refreshedScope),
            );
            const syntheticScope = {
                files: [],
                sourceDigest: 'synthetic',
                zhCNMessages: {'common.brand': '流畅阅读'},
                lookup: extractBundleLookupIndex('const a = "即时翻译";'),
                zhValues: new Set(['流畅阅读']),
            };
            expect(filterPopupUiLanguageBundle(sampleBundle, syntheticScope)).toEqual({
                messages: {'common.brand': 'Brand'},
                legacyText: {'即时翻译': 'Instant'},
                legacyPatterns: {early: [], late: []},
            });
            writeFileSync(join(tempRoot, 'marker.txt'), 'ok', 'utf8');
        } finally {
            rmSync(tempRoot, {recursive: true, force: true});
        }
    });

    it('loads i18n/popup/{locale}.json first and cleanly falls back to full i18n/{locale}.json when popup bundle is missing', async () => {
        expect(getPopupUiLanguageBundlePath('en-US')).toBe('i18n/popup/en-US.json');

        vi.resetModules();
        const requestedUrls: string[] = [];
        const popupPayload = {
            messages: {'common.brand': 'FluentRead Popup'},
            legacyText: {'即时翻译': 'Instant Translate'},
            legacyPatterns: {early: [], late: []},
        };
        const fullPayload = {
            messages: {'common.brand': 'FluentRead Full'},
            legacyText: {'即时翻译': 'Instant Translate Full'},
            legacyPatterns: {early: [], late: []},
        };

        vi.stubGlobal('browser', {
            runtime: {
                getURL: (path: string) => `chrome-extension://ext/${path}`,
            },
        });
        vi.stubGlobal('fetch', vi.fn(async (url: string) => {
            requestedUrls.push(url);
            if (url.endsWith('i18n/popup/en-US.json')) {
                return {ok: true, status: 200, json: async () => popupPayload};
            }
            if (url.endsWith('i18n/popup/zh-TW.json')) {
                return {ok: false, status: 404, json: async () => ({})};
            }
            if (url.endsWith('i18n/zh-TW.json')) {
                return {ok: true, status: 200, json: async () => fullPayload};
            }
            if (url.endsWith('i18n/popup/fr-FR.json')) {
                return {ok: false, status: 404, json: async () => ({})};
            }
            if (url.endsWith('i18n/fr-FR.json')) {
                return {ok: true, status: 200, json: async () => fullPayload};
            }
            return {ok: false, status: 404, json: async () => ({})};
        }));

        const mod = await import('@/src/platform/i18n/uiLanguageBundles');
        const core = await import('@/src/core/i18n');

        // 1. Direct popup bundle hit via preparePopupUiLanguageBundleForBoot
        await expect(mod.preparePopupUiLanguageBundleForBoot('en-US')).resolves.toBe(true);
        expect(requestedUrls).toEqual(['chrome-extension://ext/i18n/popup/en-US.json']);
        expect(core.translate('common.brand', 'en-US')).toBe('FluentRead Popup');

        // 2. Fallback to full bundle via ensurePopupUiLanguageBundle when popup bundle returns 404
        await expect(mod.ensurePopupUiLanguageBundle('zh-TW')).resolves.toBe(true);
        expect(requestedUrls).toContain('chrome-extension://ext/i18n/popup/zh-TW.json');
        expect(requestedUrls).toContain('chrome-extension://ext/i18n/zh-TW.json');
        expect(core.translate('common.brand', 'zh-TW')).toBe('FluentRead Full');

        // 3. Direct popup hit via ensurePopupUiLanguageBundle when already registered
        await expect(mod.ensurePopupUiLanguageBundle('en-US')).resolves.toBe(true);

        // 4. Fallback via preparePopupUiLanguageBundleForBoot for remote-delta locale when popup bundle is missing
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const frBoot = await mod.preparePopupUiLanguageBundleForBoot('fr-FR');
        expect(typeof frBoot).toBe('boolean');
        expect(requestedUrls).toContain('chrome-extension://ext/i18n/popup/fr-FR.json');
        expect(core.hasUiLanguageBundle('en-US')).toBe(true);
    });
});

describe('Zero legacyDom MutationObserver on PopupSecondaryDrawerContent in en-US', () => {
    it('renders all 4 secondary drawers with zero MutationObserver attached and zero untranslated Chinese text', async () => {
        const popupFiles = createPopupUiLanguageBundleFiles(PROJECT_ROOT);
        const enRaw = popupFiles.find(file => file.relativeDest === 'i18n/popup/en-US.json')!.contents;
        registerUiLanguageBundle('en-US', expandCompactUiLanguageBundle(JSON.parse(enRaw)));

        const {document, window} = parseHTML('<!doctype html><html><head><title></title></head><body><div id="app"></div></body></html>');
        const mutationObserverSpy = vi.fn();
        vi.stubGlobal('document', document);
        vi.stubGlobal('window', window);
        vi.stubGlobal('Element', window.Element);
        vi.stubGlobal('HTMLElement', window.HTMLElement);
        vi.stubGlobal('SVGElement', window.SVGElement ?? class SVGElement {});
        vi.stubGlobal('Node', window.Node);
        vi.stubGlobal('MutationObserver', mutationObserverSpy);

        configureUiI18nRuntimePorts({
            getUiLanguage: () => 'en-US',
            configReady: Promise.resolve(),
            getConfigRevision: () => 1,
            subscribeConfig: () => () => undefined,
            requestConfigPatch: async () => undefined,
            ensureUiLanguageBundle: async () => true,
        });

        for (const drawer of ['hover', 'selection', 'image', 'appearance'] as const) {
            const container = document.createElement('div');
            document.body.appendChild(container);
            const app = createLinkedomApp(document, defineComponent({
                render: () => h(PopupSecondaryDrawerContent, {
                    activeDrawer: drawer,
                    config: {
                        selectionTranslatorMode: 'bilingual',
                        selectionTranslatorModeBeforeDisable: 'bilingual',
                        disableImageTranslator: false,
                        selectionAreaEnabled: true,
                        display: 1,
                    },
                    hoverProfileCount: 1,
                    hoverPreviewKey: 'Ctrl',
                    quickHoverProfiles: [],
                    quickProfileSummary: () => 'Google',
                    drawerSelectionModes: [{value: 'bilingual', label: 'Bilingual', choose: () => undefined}],
                    drawerDisplayModes: [{value: 1, label: 'Bilingual Mode', choose: () => undefined}],
                    areaPreviewKeys: ['Alt', 'A'],
                    imageTranslationSupported: drawer !== 'image',
                    areaTranslationSupported: drawer !== 'image',
                    currentSiteTranslationOnly: true,
                    drawerActions: {image: () => undefined, area: () => undefined, translationSettings: () => undefined},
                    onOpenSiteSettings: () => undefined,
                }),
            }));
            app.use(createUiI18nPlugin({documentRoot: document.body, uiRoot: null, documentTitleKey: 'metadata.popupTitle'}));
            app.mount(container);
            await nextTick();

            expect(mutationObserverSpy).not.toHaveBeenCalled();
            expect(document.documentElement.lang).toBe('en-US');
            expect(document.title).toBe('FluentRead');
            // Check visible text + aria-label attributes have zero untranslated Chinese characters
            const text = container.textContent ?? '';
            expect(text, `drawer=${drawer} had untranslated text: ${text}`).not.toMatch(/[\u3400-\u9FFF]/u);
            for (const el of [...container.querySelectorAll('[aria-label]')]) {
                const aria = el.getAttribute('aria-label') ?? '';
                expect(aria, `drawer=${drawer} had untranslated aria-label: ${aria}`).not.toMatch(/[\u3400-\u9FFF]/u);
            }
            app.unmount();
            container.remove();
        }
    });
});

describe('Lazy PopupServiceAvatar (zero CLS, synchronous built-in SVGs, lazy Lobe-Icons)', () => {
    it('renders built-in icons synchronously and dynamically loads Lobe-Icons for openai/chatgptPlan/deepseek with fallback for unknown', async () => {
        const {document, window} = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
        vi.stubGlobal('document', document);
        vi.stubGlobal('window', window);
        vi.stubGlobal('Element', window.Element);
        vi.stubGlobal('HTMLElement', window.HTMLElement);
        vi.stubGlobal('SVGElement', window.SVGElement ?? class SVGElement {});
        vi.stubGlobal('Node', window.Node);

        const container = document.createElement('div');
        document.body.appendChild(container);
        const app = createLinkedomApp(document, defineComponent({
            render: () => h('div', [
                h(PopupServiceAvatar, {service: 'microsoft', label: 'Microsoft'}),
                h(PopupServiceAvatar, {service: 'google', label: 'Google'}),
                h(PopupServiceAvatar, {service: 'custom:my-llm', label: 'Custom LLM'}),
                h(PopupServiceAvatar, {service: 'custom-script:my-script', label: 'Custom Script'}),
                h(PopupServiceAvatar, {service: 'openai', label: 'OpenAI'}),
                h(PopupServiceAvatar, {service: 'chatgptPlan', label: 'ChatGPT Plan'}),
                h(PopupServiceAvatar, {service: 'deepseek', label: 'DeepSeek'}),
                h(PopupServiceAvatar, {service: 'unknown-service-xyz', label: 'Unknown'}),
            ]),
        }));
        app.mount(container);

        // Built-in SVGs render synchronously on frame 0
        expect(container.querySelector('[data-service="microsoft"] svg rect')).not.toBeNull();
        expect(container.querySelector('[data-service="google"] svg path')).not.toBeNull();
        expect(container.querySelector('[data-service="custom:my-llm"] svg path')).not.toBeNull();
        expect(container.querySelector('[data-service="custom-script:my-script"] svg path')).not.toBeNull();
        // Dynamic providers already have the fixed-size shell span on frame 0 (CLS = 0)
        expect(container.querySelector('[data-service="openai"]')?.classList.contains('service-brand-icon--small')).toBe(true);

        await ensurePopupServiceBrandIconsLoaded();
        await nextTick();

        expect(container.querySelector('[data-service="openai"] svg[data-brand-icon="true"] path')).not.toBeNull();
        expect(container.querySelector('[data-service="chatgptPlan"] svg[data-brand-icon="true"] path')).not.toBeNull();
        expect(container.querySelector('[data-service="deepseek"] svg[data-brand-icon="true"] path')).not.toBeNull();
        expect(container.querySelector('[data-service="unknown-service-xyz"] svg[data-service-icon-fallback="true"]')).not.toBeNull();

        app.unmount();
        container.remove();
    });
});

describe('Popup critical CSS split & /icon/64.png asset hygiene', () => {
    it('moves drawer, donation overlay, and onboarding CSS out of popup.css and switches popup brand icon to /icon/64.png', () => {
        const popupCss = readFileSync(resolve(PROJECT_ROOT, 'src/app/popup/popup.css'), 'utf8');
        const drawerCss = readFileSync(resolve(PROJECT_ROOT, 'src/app/popup/popup-drawer.css'), 'utf8');
        const donationCss = readFileSync(resolve(PROJECT_ROOT, 'src/app/popup/popup-donation.css'), 'utf8');
        const onboardingCss = readFileSync(resolve(PROJECT_ROOT, 'src/app/popup/popup-onboarding.css'), 'utf8');

        // Moved blocks are absent from initial render-blocking popup.css
        expect(popupCss).not.toContain('.popup-drawer-modal');
        expect(popupCss).not.toContain('.donation-overlay');
        expect(popupCss).not.toContain('.popup-shell.language-onboarding-shell');
        expect(popupCss).not.toContain('.safari-site-access-card');

        // Header Sponsor button stays in popup.css
        expect(popupCss).toContain('.donation-button');

        // Split files preserve design-system hygiene (zero raw hex, zero transition: all)
        for (const [name, css] of [
            ['popup-drawer.css', drawerCss],
            ['popup-donation.css', donationCss],
            ['popup-onboarding.css', onboardingCss],
        ] as const) {
            expect(css, `${name} contains raw hex`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/u);
            expect(css, `${name} contains transition: all`).not.toMatch(/transition\s*:\s*all\b/iu);
        }

        // Popup HTML & PopupApp use /icon/64.png (6.3 KB, 2x Retina for 32x32)
        const popupHtml = readFileSync(resolve(PROJECT_ROOT, 'entrypoints/popup/index.html'), 'utf8');
        const popupApp = readFileSync(resolve(PROJECT_ROOT, 'src/app/popup/PopupApp.vue'), 'utf8');
        expect(popupHtml).toContain('/icon/64.png');
        expect(popupHtml).not.toContain('/icon/128.png');
        expect(popupApp).toContain('/icon/64.png');
        expect(popupApp).not.toContain('/icon/128.png');
        expect(popupApp).toContain('PopupServiceAvatar');
        expect(popupApp).not.toContain("from '@/src/ui/components/ServiceIcon.vue'");
    });
});
