/**
 * @file tests/perfWaveBundleUi.test.ts
 * 文件职责：验证 Bundle/Boot/Idle/UI/i18n 性能优化波次（Wave 0 + Wave 1A）的所有构建回归修复、零空闲开销与增量扫描行为，并保障新增与修改路径四维 100% 覆盖率。
 */
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {runInNewContext} from 'node:vm';
import {parseHTML} from 'linkedom';
import {createRenderer, defineComponent, h, markRaw, nextTick, ref} from 'vue';
import {afterEach, describe, expect, it, vi} from 'vitest';
import type {EntrypointGroup} from 'wxt';
import * as viteHelpers from '@/scripts/testing/wxt-vite-helpers';
import {interfaceSkinOptions} from '@/src/core/config/interfaceAppearance';
import {ensureInterfaceSkinStyles, ON_DEMAND_CRAFT_SKIN_IDS} from '@/src/ui/interfaceSkinStyles';
import UiTooltip, {type UiTooltipInstance} from '@/src/ui/components/UiTooltip.vue';
import {Config} from '@/src/core/config/model';
import {
    buildModifiedSettingsOverview,
    countModifiedSettings,
} from '@/src/features/settings/model/modifiedSettings';
import {
    NAVIGATION_SECTION_ALIASES as NAV_ALIASES_FULL,
    NAVIGATION_SECTION_IDS as NAV_IDS_FULL,
    settingsSearchTargets,
} from '@/src/features/settings/model/navigation';
import {
    isAllowedSettingsTarget,
    NAVIGATION_SECTION_ALIASES,
    NAVIGATION_SECTION_IDS,
    SETTINGS_SECTION_TARGETS,
} from '@/src/features/settings/model/sectionWhitelist';
import {createOpenOptionsPageHandler} from '@/src/features/settings/background/openOptionsHandler';
import {observeUiDocument} from '@/src/ui/i18n/legacyDom';
import type {UiI18nContext} from '@/src/ui/i18n/types';
import type {UiLanguage} from '@/src/core/i18n/language';
import {installContentPageLifecycle} from '@/src/app/content/pageLifecycle';

afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('Wave 0/1A build-hook regression fixes (wxt-vite-helpers)', () => {
    it('keeps MV3 ESM background separate from extension UI pages so both remoteConfigStorage and scopedChineseCatalog apply', () => {
        const popup = {type: 'popup', name: 'popup'};
        const options = {type: 'options', name: 'options'};
        const worker = {type: 'unlisted-script', name: 'localTranslationWorker'};
        const bgModule = {type: 'background', name: 'background', options: {type: 'module'}};
        const groups = [[popup, options], [worker], bgModule] as unknown as EntrypointGroup[];

        viteHelpers.mergeModuleWorkersIntoExtensionPages(groups);

        // Module worker merges into UI pages, while MV3 ESM background remains its own group
        expect(groups).toHaveLength(2);
        expect(groups[0]).toEqual([popup, options, worker]);
        expect(groups[1]).toBe(bgModule);

        // UI pages + module workers receive remoteConfigStorageBuildPlugin (no Dexie/JSZip/pako in UI store!)
        const uiCfg: {plugins?: unknown[]} = {plugins: []};
        viteHelpers.extendRemoteConfigBuildConfig([popup, options, worker], uiCfg);
        expect(uiCfg.plugins).toHaveLength(1);
        expect((uiCfg.plugins![0] as {name: string}).name).toBe('fluentread-remote-config-storage');

        // Pure module workers without UI pages or with unknown unlisted-script do NOT receive remoteConfigStorageBuildPlugin
        const workerOnlyCfg: {plugins?: unknown[]} = {plugins: []};
        viteHelpers.extendRemoteConfigBuildConfig([worker], workerOnlyCfg);
        expect(workerOnlyCfg.plugins).toEqual([]);

        // MV3 ESM background keeps real IndexedDB config storage (no remote plugin)
        const bgRemoteCfg: {plugins?: unknown[]} = {plugins: []};
        viteHelpers.extendRemoteConfigBuildConfig([bgModule], bgRemoteCfg);
        expect(bgRemoteCfg.plugins).toEqual([]);

        // MV3 ESM background NOW receives scopedChineseCatalogBuildPlugin (no 338 KiB full zh-cn-catalog!)
        const bgZhCfg: {plugins?: unknown[]} = {plugins: []};
        viteHelpers.extendScopedChineseCatalogBuildConfig([bgModule], bgZhCfg);
        expect(bgZhCfg.plugins).toHaveLength(1);
        expect((bgZhCfg.plugins![0] as {name: string}).name).toBe('fluentread-scoped-chinese-catalog');

        // MV3 ESM background STILL gets extensionSharedContentBridgePlugin to share /content-scripts/chunks/shared-*.esm.js
        const bgBridgeCfg: {plugins?: unknown[]} = {plugins: []};
        viteHelpers.extendExtensionSharedContentBridgeConfig([bgModule], bgBridgeCfg);
        expect(bgBridgeCfg.plugins).toHaveLength(1);
        expect((bgBridgeCfg.plugins![0] as {name: string}).name).toBe('fluentread-extension-shared-content-bridge');

        // Classic MV2 background does NOT get extensionSharedContentBridgePlugin
        const classicBgBridgeCfg: {plugins?: unknown[]} = {plugins: []};
        viteHelpers.extendExtensionSharedContentBridgeConfig([{type: 'background', name: 'background'}], classicBgBridgeCfg);
        expect(classicBgBridgeCfg.plugins).toEqual([]);

        // hasExtensionUiPages is false for MV3 ESM background so compactChineseCatalogBuildPlugin never collides with scoped catalog
        expect(viteHelpers.hasExtensionUiPages([bgModule])).toBe(false);
        expect(viteHelpers.hasExtensionUiPages([popup, options, worker])).toBe(true);
    });

    it('splits WXT 0.21+ combined [background(module), ...pages] esm group so UI pages and MV3 ESM background both keep their build optimizations', () => {
        const bgModule = {type: 'background', name: 'background', options: {type: 'module'}};
        const popup = {type: 'popup', name: 'popup'};
        const options = {type: 'options', name: 'options'};
        const worker = {type: 'unlisted-script', name: 'localTranslationWorker'};
        const groups = [[bgModule, popup, options], [worker]] as unknown as EntrypointGroup[];

        viteHelpers.mergeModuleWorkersIntoExtensionPages(groups);

        expect(groups).toHaveLength(2);
        expect(groups[0]).toEqual([popup, options, worker]);
        expect(groups[1]).toEqual([bgModule]);
        expect(viteHelpers.hasExtensionUiPages(groups[0] as never)).toBe(true);
        expect(viteHelpers.hasExtensionUiPages(groups[1] as never)).toBe(false);
        expect(viteHelpers.hasModuleBackgroundGroup(groups)).toBe(true);
    });

    it('splits vendor-storage into granular vendor-dexie, vendor-jszip, vendor-pako, and vendor-noble chunks', () => {
        const cfg: {build?: {rolldownOptions?: {output?: {codeSplitting?: {groups: {name: string; test: RegExp}[]}}}}} = {};
        viteHelpers.configureExtensionUiChunks([{type: 'popup'}, {type: 'options'}], cfg);
        const groups = cfg.build!.rolldownOptions!.output!.codeSplitting!.groups;
        const choose = (id: string) => groups.find(g => g.test.test(id))?.name;
        expect(choose('/repo/node_modules/dexie/dist/dexie.mjs')).toBe('vendor-dexie');
        expect(choose('/repo/node_modules/jszip/lib/index.js')).toBe('vendor-jszip');
        expect(choose('/repo/node_modules/pako/dist/pako.esm.mjs')).toBe('vendor-pako');
        expect(choose('/repo/node_modules/@noble/hashes/sha256.js')).toBe('vendor-noble');
        expect(groups.some(g => g.name === 'vendor-storage' || g.name === 'vendor-archive')).toBe(false);
    });
});

describe('Wave 0/1A sectionWhitelist parity & zero-navigation background coupling', () => {
    it('matches navigation.ts section IDs, aliases, and every (sectionId, targetId) pair 1-for-1', () => {
        expect([...NAVIGATION_SECTION_IDS]).toEqual([...NAV_IDS_FULL]);
        expect([...NAVIGATION_SECTION_ALIASES.entries()]).toEqual([...NAV_ALIASES_FULL.entries()]);

        const expectedBySection = new Map<string, Set<string>>();
        for (const target of settingsSearchTargets) {
            let bucket = expectedBySection.get(target.sectionId);
            if (!bucket) {
                bucket = new Set();
                expectedBySection.set(target.sectionId, bucket);
            }
            bucket.add(target.targetId);
            expect(isAllowedSettingsTarget(target.sectionId as never, target.targetId)).toBe(true);
        }

        expect(Object.keys(SETTINGS_SECTION_TARGETS).sort()).toEqual([...expectedBySection.keys()].sort());
        for (const [sectionId, expectedSet] of expectedBySection) {
            const actualSet = SETTINGS_SECTION_TARGETS[sectionId as keyof typeof SETTINGS_SECTION_TARGETS];
            expect([...(actualSet ?? [])].sort()).toEqual([...expectedSet].sort());
        }

        expect(isAllowedSettingsTarget(undefined, 'plugin-master-setting')).toBe(false);
        expect(isAllowedSettingsTarget('settings-about', 'non-existent')).toBe(false);
        expect(isAllowedSettingsTarget('settings-general', 'non-existent')).toBe(false);
    });

    it('openOptionsHandler has zero static import of settings/model/navigation and validates targets strictly', async () => {
        const handlerSrc = readFileSync(
            resolve(process.cwd(), 'src/features/settings/background/openOptionsHandler.ts'),
            'utf8',
        );
        expect(handlerSrc).not.toContain('model/navigation');
        expect(handlerSrc).toContain('model/sectionWhitelist');

        const openDefaultPage = vi.fn(async () => undefined);
        const openSection = vi.fn(async () => undefined);
        const handler = createOpenOptionsPageHandler({openDefaultPage, openSection});

        await expect(handler.handle({
            type: 'openOptionsPage',
            section: 'settings-general',
            target: 'plugin-master-setting',
        })).resolves.toEqual({success: true});
        expect(openSection).toHaveBeenCalledWith('settings-general', undefined, 'plugin-master-setting');

        await expect(handler.handle({
            type: 'openOptionsPage',
            section: 'settings-general',
            target: 'invalid-target',
        })).rejects.toThrow('无效的设置目标');
    });
});

describe('Wave 1A countModifiedSettings exact parity with buildModifiedSettingsOverview', () => {
    it('matches buildModifiedSettingsOverview().count across scalar, mapping, sensitive, extra, and non-record mutations', () => {
        const defaults = new Config();
        expect(countModifiedSettings(defaults)).toBe(0);
        expect(countModifiedSettings(defaults, new Config())).toBe(0);

        // Credentials and excluded fields (count, uiLanguageSetupCompleted) do not inflate count
        const withSecrets = Object.assign(new Config(), {
            count: 999,
            token: {openai: 'sk-secret'},
            deeplKey: 'secret',
            customOpenAIProviders: [{id: 'custom:1', name: 'X', endpoint: 'https://x.test/v1', models: ['m'], apiKey: 'sk-1'}],
        });
        expect(countModifiedSettings(withSecrets)).toBe(buildModifiedSettingsOverview(withSecrets).count);

        // Multiple scalar + mapping changes (addition, modification, deletion, sensitive subkey)
        const modified = Object.assign(new Config(), {
            service: 'openai',
            to: 'en',
            theme: 'dark',
            disableFloatingBall: true,
            model: {...defaults.model, openai: 'gpt-4o', customExtraService: 'm1'},
            proxy: {openai: 'https://proxy.example.com', apiKey: 'should-ignore-sensitive-subkey'},
            smartRouting: {...defaults.smartRouting, enabled: true, mode: 'fast'},
            translationAppearance: {...defaults.translationAppearance, textColor: '#123456'},
        });
        expect(countModifiedSettings(modified)).toBe(buildModifiedSettingsOverview(modified).count);
        expect(countModifiedSettings(modified, new Config())).toBe(buildModifiedSettingsOverview(modified, new Config()).count);

        // Custom defaultConfig where a mapping key exists in defaultConfig but is removed or replaced with non-record
        const customBaseline = Object.assign(new Config(), {
            proxy: {openai: 'https://a.test', deepl: 'https://b.test', secretToken: 'ignored'} as Record<string, string>,
            service: 'deepseek',
        });
        const customTarget = Object.assign(new Config(), {
            proxy: {openai: 'https://a.test', google: 'https://c.test', apiKey: 'ignored'} as Record<string, string>,
            service: 'openai',
        });
        expect(countModifiedSettings(customTarget, customBaseline)).toBe(
            buildModifiedSettingsOverview(customTarget, customBaseline).count,
        );

        // Extra unknown non-sensitive and sensitive fields + undefined vs mapping record edge cases
        const rawBaseline = Object.assign(new Config(), {
            proxy: undefined,
            customBody: 'not-a-record',
        }) as unknown as Config;
        const rawTarget = {
            ...new Config(),
            proxy: undefined,
            customBody: 'changed-non-record',
            extraPublicField: 'hello',
            extraSecretToken: 'should-skip',
            count: 123,
        };
        expect(countModifiedSettings(rawTarget, rawBaseline)).toBe(
            buildModifiedSettingsOverview(rawTarget, rawBaseline).count,
        );

        // Mapping field where before is undefined and after is a record, and vice versa
        const beforeUndefinedMapping = Object.assign(new Config(), {proxy: undefined}) as unknown as Config;
        const afterRecordMapping = Object.assign(new Config(), {proxy: {openai: 'https://p.test'}});
        expect(countModifiedSettings(afterRecordMapping, beforeUndefinedMapping)).toBe(
            buildModifiedSettingsOverview(afterRecordMapping, beforeUndefinedMapping).count,
        );
        expect(countModifiedSettings(beforeUndefinedMapping, afterRecordMapping)).toBe(
            buildModifiedSettingsOverview(beforeUndefinedMapping, afterRecordMapping).count,
        );

        // Mapping field where before is record and after is non-record string (fallback to 1 field change)
        const nonRecordAfter = Object.assign(new Config(), {proxy: 'raw-string'}) as unknown as Config;
        expect(countModifiedSettings(nonRecordAfter, afterRecordMapping)).toBe(
            buildModifiedSettingsOverview(nonRecordAfter, afterRecordMapping).count,
        );
        expect(countModifiedSettings(afterRecordMapping, nonRecordAfter)).toBe(
            buildModifiedSettingsOverview(afterRecordMapping, nonRecordAfter).count,
        );

        // Extra field with value undefined (equal to undefined) and non-undefined
        const withUndefinedExtra = {...new Config(), customExtraUndef: undefined, customExtraVal: 42};
        expect(countModifiedSettings(withUndefinedExtra)).toBe(
            buildModifiedSettingsOverview(withUndefinedExtra).count,
        );
    });
});

describe('Wave 1A incremental dirty-node scanning in legacyDom.ts', () => {
    it('scans only dirty mutated nodes/subtrees instead of rescanning the entire document root', async () => {
        vi.useFakeTimers();
        const {document, window} = parseHTML(
            '<html><body><main id="root"><section id="unchanged"><p>设置</p><span title="设置">旧节点</span></section><section id="target"><p id="p1">原文</p></section><div data-i18n-ignore><p id="ignored">设置</p></div></main></body></html>',
        );
        const observers: Array<{observe: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn>; callback: MutationCallback}> = [];
        class FakeObserver {
            observe = vi.fn();
            disconnect = vi.fn();
            constructor(readonly callback: MutationCallback) {observers.push(this);}
        }
        for (const [k, v] of Object.entries({document, Node: window.Node, MutationObserver: FakeObserver})) {
            vi.stubGlobal(k, v);
        }

        const language = ref<UiLanguage>('en-US');
        const translateLegacy = vi.fn((text: string) => {
            if (text === '设置') return 'Settings';
            if (text === '新按钮') return 'New Button';
            if (text === '提示文案') return 'Tooltip Copy';
            if (text === '动态文本') return 'Dynamic Text';
            return text;
        });
        const ctx: UiI18nContext = {
            language,
            bundleRevision: ref(0),
            t: k => k,
            translateLegacy,
            setLanguage: async () => true,
            dispose: () => undefined,
        };

        const root = document.getElementById('root') as unknown as HTMLElement;
        const stop = observeUiDocument(root, ctx);
        await vi.runAllTimersAsync();
        expect(root.querySelector('#unchanged p')?.textContent).toBe('Settings');

        // Reset call counts after initial full scan
        translateLegacy.mockClear();

        // 1. Add a single new child element -> ONLY the added element is translated (unchanged section is NOT revisited!)
        const newBtn = document.createElement('button');
        newBtn.setAttribute('title', '提示文案');
        newBtn.textContent = '新按钮';
        const commentNode = document.createComment('ignored-comment');
        const disconnectedEl = document.createElement('div');
        disconnectedEl.textContent = '设置';
        const ignoredAdded = document.createElement('div');
        ignoredAdded.setAttribute('data-i18n-ignore', '');
        ignoredAdded.textContent = '设置';
        root.querySelector('#target')!.appendChild(newBtn);

        observers[0]!.callback([
            // Pure removal record (empty addedNodes) -> ignored, no work
            {type: 'childList', target: root.querySelector('#target')!, addedNodes: []} as unknown as MutationRecord,
            // Ignored target childList -> skipped
            {type: 'childList', target: root.querySelector('[data-i18n-ignore]')!, addedNodes: [newBtn]} as unknown as MutationRecord,
            // Real added element + comment + detached + ignored element
            {type: 'childList', target: root.querySelector('#target')!, addedNodes: [newBtn, commentNode, disconnectedEl, ignoredAdded]} as unknown as MutationRecord,
        ], observers[0] as unknown as MutationObserver);
        await vi.runAllTimersAsync();

        expect(newBtn.textContent).toBe('New Button');
        expect(newBtn.getAttribute('title')).toBe('Tooltip Copy');
        // Unchanged section was NEVER touched; only the 2 strings on newBtn were passed to translateLegacy
        expect(translateLegacy).toHaveBeenCalledTimes(2);
        expect(translateLegacy).toHaveBeenCalledWith('提示文案');
        expect(translateLegacy).toHaveBeenCalledWith('新按钮');

        // 2. Attribute mutation on target element
        translateLegacy.mockClear();
        const p1 = root.querySelector('#p1') as unknown as HTMLElement;
        p1.setAttribute('aria-label', '设置');
        observers[0]!.callback([
            {type: 'attributes', target: root.querySelector('[data-i18n-ignore]')!} as unknown as MutationRecord,
            {type: 'attributes', target: p1} as unknown as MutationRecord,
        ], observers[0] as unknown as MutationObserver);
        await vi.runAllTimersAsync();
        expect(p1.getAttribute('aria-label')).toBe('Settings');
        expect(translateLegacy).toHaveBeenCalledTimes(1);

        // 3. characterData mutation on a text node (and skipped when parent becomes ignored before flush)
        translateLegacy.mockClear();
        const textNode = p1.firstChild as unknown as Text;
        textNode.data = '动态文本';
        const delayedSpan = document.createElement('span');
        const delayedText = document.createTextNode('设置');
        delayedSpan.appendChild(delayedText);
        p1.appendChild(delayedSpan);
        observers[0]!.callback([
            {type: 'characterData', target: textNode} as unknown as MutationRecord,
            {type: 'characterData', target: delayedText} as unknown as MutationRecord,
        ], observers[0] as unknown as MutationObserver);
        // Mark delayedSpan ignored after queueing, before flush runs
        delayedSpan.setAttribute('data-i18n-ignore', '');
        await vi.runAllTimersAsync();
        expect(textNode.data).toBe('Dynamic Text');
        expect(delayedText.data).toBe('设置');
        expect(translateLegacy).toHaveBeenCalledTimes(1);

        // 3b. Switch back to zh-CN then mutate -> observer stays active to restore Chinese
        translateLegacy.mockClear();
        language.value = 'zh-CN';
        await vi.runAllTimersAsync();
        const lateZh = document.createElement('span');
        lateZh.textContent = '设置';
        p1.appendChild(lateZh);
        observers[0]!.callback([
            {type: 'childList', target: p1, addedNodes: [lateZh]} as unknown as MutationRecord,
        ], observers[0] as unknown as MutationObserver);
        await vi.runAllTimersAsync();
        language.value = 'en-US';
        await vi.runAllTimersAsync();

        // 4. Root itself marked data-i18n-ignore during incremental dirty flush -> cleanly returns without translating
        translateLegacy.mockClear();
        root.setAttribute('data-i18n-ignore', '');
        const lateEl = document.createElement('span');
        lateEl.textContent = '设置';
        root.appendChild(lateEl);
        // Simulate a dirty node queued right before root became ignored
        observers[0]!.callback([
            {type: 'characterData', target: document.createTextNode('设置')} as unknown as MutationRecord,
        ], observers[0] as unknown as MutationObserver);
        // Temporarily un-ignore to queue, then re-ignore before timer fires
        root.removeAttribute('data-i18n-ignore');
        observers[0]!.callback([
            {type: 'childList', target: root, addedNodes: [lateEl]} as unknown as MutationRecord,
        ], observers[0] as unknown as MutationObserver);
        root.setAttribute('data-i18n-ignore', '');
        await vi.runAllTimersAsync();
        expect(translateLegacy).not.toHaveBeenCalled();

        stop();
        // Post-dispose mutation callback exits cleanly without scheduling a timer
        root.removeAttribute('data-i18n-ignore');
        observers[0]!.callback([
            {type: 'attributes', target: p1} as unknown as MutationRecord,
        ], observers[0] as unknown as MutationObserver);
        expect(vi.getTimerCount()).toBe(0);
    });
});

describe('Wave 0/1A pageLifecycle zero-timer invalidation', () => {
    it('installContentPageLifecycle ignores untrusted focus and cleans up without timers', () => {
        vi.useFakeTimers();
        const target = new EventTarget();
        const controller = new AbortController();
        const readInvalid = vi.fn(() => false);
        const actions = {suspend: vi.fn(), resume: vi.fn(), dispose: vi.fn()};
        const lifecycle = installContentPageLifecycle(
            target,
            controller.signal,
            actions,
            {get isInvalid() { return readInvalid(); }},
        );
        expect(lifecycle.isSuspended()).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
        // Untrusted focus is ignored
        target.dispatchEvent(new Event('focus'));
        expect(readInvalid).not.toHaveBeenCalled();
        controller.abort();
    });
});

describe('Wave 2 cs-shared-core decomposition & craft skin CSS slicer', () => {
    it('decomposes cs-shared-core into acyclic cs-feature-domains, cs-services-core, cs-config-runtime, and cs-shared-core bridges', () => {
        const names = viteHelpers.SHARED_CONTENT_BRIDGE_TARGETS.map(t => t.entryName);
        expect(names).toContain('shared-feature-domains');
        expect(names).toContain('shared-services-core');
        expect(names).toContain('shared-config-runtime');
        expect(names).toContain('shared-ui-primitives');
        expect(names).toContain('shared-core');

        const seenFiles = new Set<string>();
        for (const target of viteHelpers.SHARED_CONTENT_BRIDGE_TARGETS) {
            for (const file of [...(target.localFiles ?? []), ...(target.aliasLocalFiles ?? [])]) {
                expect(seenFiles.has(file), `duplicate bridge file ${file}`).toBe(false);
                seenFiles.add(file);
            }
        }

        const cfg: {plugins?: unknown[]; build?: {rolldownOptions?: {output?: {codeSplitting?: {groups: {name: string; includeDependenciesRecursively?: boolean; test: RegExp}[]}}}}} = {};
        viteHelpers.configureSharedContentScriptBuild([
            {type: 'content-script', name: 'content', inputPath: '/repo/entrypoints/content.ts'},
            {type: 'content-script', name: 'supportedFrame', inputPath: '/repo/entrypoints/supportedFrame.content.ts'},
        ], cfg as never);
        const groups = cfg.build!.rolldownOptions!.output!.codeSplitting!.groups;
        const choose = (id: string) => groups.find(g => g.test.test(id))?.name;
        expect(choose('/repo/src/features/image-translation/core.ts')).toBe('cs-feature-domains');
        expect(choose('/repo/src/features/document-translation/core/arxivPaperUrl.ts')).toBe('cs-feature-domains');
        expect(choose('/repo/src/core/config/mangaSiteCatalog.ts')).toBe('cs-feature-domains');
        expect(choose('/repo/src/core/config/mangaReaderProfiles.ts')).toBe('cs-feature-domains');
        expect(choose('/repo/src/core/config/manga.ts')).toBe('cs-feature-domains');
        expect(choose('/repo/src/ui/translationLoadingIndicator.ts')).toBe('cs-translation-dom');
        expect(choose('/repo/src/features/full-page-translation/toolbarStatus.ts')).toBe('cs-ui-primitives');
        expect(choose('/repo/src/core/config/popupViewModel.ts')).toBe('cs-ui-primitives');
        expect(choose('/repo/src/core/i18n/language.ts')).toBe('cs-ui-primitives');
        expect(choose('/repo/src/platform/browser/capabilities.ts')).toBe('cs-ui-primitives');
        expect(choose('/repo/src/services/config/authorityState.ts')).toBe('cs-config-runtime');
        expect(choose('/repo/src/services/translation/capabilities.ts')).toBe('cs-config-runtime');
        expect(choose('/repo/src/services/translation/errors.ts')).toBe('cs-ui-primitives');
        expect(choose('/repo/src/services/translation/requestScheduler.ts')).toBe('cs-services-core');
        expect(choose('/repo/src/core/config/validation.ts')).toBe('cs-shared-core');
    });

    it('slices every single one of the 15 craft skins from popup-skins-themes.css and keeps default skin 0 B', async () => {
        const craftSkins = interfaceSkinOptions.filter(s => s.kind === 'craft').map(s => s.value);
        expect([...ON_DEMAND_CRAFT_SKIN_IDS].sort()).toEqual([...craftSkins].sort());

        const plugin = viteHelpers.popupCraftSkinSplitBuildPlugin(process.cwd());
        expect(plugin.resolveId('@/src/ui/styles/interface-skins/popup-skins-themes.css')).toBeNull();
        expect(plugin.resolveId('other.css?skin=liquid-glass')).toBeNull();
        expect(plugin.resolveId('src/ui/styles/interface-skins/popup-skins-themes.css?skin=INVALID!')).toBeNull();
        expect(plugin.load('other-id')).toBeNull();
        expect(() => plugin.load('\0fluentread-popup-craft-skin:nonexistent.css')).toThrow('Unknown popup craft skin');

        for (const skinId of craftSkins) {
            const resolvedId = plugin.resolveId(`@/src/ui/styles/interface-skins/popup-skins-themes.css?skin=${skinId}`);
            expect(resolvedId).toBe(`\0fluentread-popup-craft-skin:${skinId}.css`);
            const slice = plugin.load(resolvedId!);
            expect(slice).toBeTruthy();
            expect(slice!).toContain(`[data-interface-skin="${skinId}"]`);
            expect(slice!.length).toBeLessThan(8000);
        }

        // configureExtensionUiChunks attaches popupCraftSkinSplitBuildPlugin to UI pages (and prod HTML comment stripper)
        const uiCfg: {mode?: string; plugins?: unknown[]; build?: Record<string, unknown>} = {mode: 'production'};
        viteHelpers.configureExtensionUiChunks([{type: 'popup'}], uiCfg as never);
        expect((uiCfg.plugins as Array<{name: string}>).some(p => p.name === 'fluentread-popup-craft-skin-split')).toBe(true);
        const htmlStripper = (uiCfg.plugins as Array<{name: string; transformIndexHtml?: {handler: (html: string) => string}}>)
            .find(p => p.name === 'fluentread-strip-extension-html-comments');
        expect(htmlStripper?.transformIndexHtml?.handler('<!doctype html>\n<!-- header -->\n<html><body>ok</body></html>'))
            .toBe('<!doctype html>\n<html><body>ok</body></html>');

        // ensureInterfaceSkinStyles: default returns immediately without loading craft CSS; craft skins load & deduplicate
        await expect(ensureInterfaceSkinStyles('default')).resolves.toBeUndefined();
        for (const skinId of craftSkins) {
            await expect(ensureInterfaceSkinStyles(skinId)).resolves.toBeUndefined();
        }
        // Second call hits cached promise
        await expect(ensureInterfaceSkinStyles('liquid-glass')).resolves.toBeUndefined();
    });

    it('keeps Popup boot free of ElTooltip, static tldts domain.ts, and monolithic interface-skins.css', () => {
        const popupIndex = readFileSync(resolve(process.cwd(), 'src/app/popup/index.ts'), 'utf8');
        const popupApp = readFileSync(resolve(process.cwd(), 'src/app/popup/PopupApp.vue'), 'utf8');
        const pageActions = readFileSync(resolve(process.cwd(), 'src/app/popup/pageActions.ts'), 'utf8');
        expect(popupIndex).toContain('popup-interface-core.css');
        expect(popupIndex).not.toContain('interface-skins.css');
        expect(popupIndex).not.toContain('components/tooltip/style/css');
        expect(popupApp).not.toContain('ElTooltip');
        expect(popupApp).not.toContain('element-plus/es/components/tooltip');
        expect(popupApp).not.toContain("from '@/src/core/site-rules/domain'");
        expect(popupApp).toContain("from '@/src/core/site-rules/subframeDomain'");
        expect(pageActions).not.toMatch(/^import\s+.*from\s+['"]@\/src\/core\/site-rules\/domain['"]/mu);
    });
});

describe('Wave 2 UiTooltip lightweight accessible tooltip', () => {
    function createLinkedomMount(dom: ReturnType<typeof parseHTML>) {
        const {document} = dom;
        const renderer = createRenderer<Node, HTMLElement>({
            patchProp(node, key, previous, value) {
                if (/^on[A-Z]/u.test(key)) {
                    const event = key.slice(2).toLowerCase();
                    if (previous) node.removeEventListener(event, previous);
                    if (value) node.addEventListener(event, value);
                } else if (key === 'style' && value && typeof value === 'object') {
                    for (const [k, v] of Object.entries(value as Record<string, string>)) {
                        (node as HTMLElement).style.setProperty(k, v);
                    }
                } else if (key === 'class') {
                    const classes = Array.isArray(value) ? value.flat().filter(Boolean).join(' ') : String(value ?? '');
                    if (classes) node.setAttribute('class', classes);
                    else node.removeAttribute('class');
                } else if (value == null || value === false) {
                    node.removeAttribute(key);
                } else {
                    node.setAttribute(key, String(value));
                }
            },
            insert: (node, parent, anchor) => parent.insertBefore(node, anchor || null),
            remove: node => node.parentNode?.removeChild(node),
            createElement: tag => markRaw(document.createElement(tag)) as unknown as HTMLElement,
            createText: text => document.createTextNode(text) as unknown as Node,
            createComment: text => document.createComment(text) as unknown as Node,
            setText: (node, text) => {node.nodeValue = text;},
            setElementText: (node, text) => {node.textContent = text;},
            parentNode: node => node.parentNode as HTMLElement | null,
            nextSibling: node => node.nextSibling as Node | null,
            querySelector: selector => document.querySelector(selector) as unknown as HTMLElement | null,
        });
        return renderer;
    }

    it('handles hover, focus, enterable popper, Escape, disabled, all placements, viewport flip, and expose methods', async () => {
        vi.useFakeTimers();
        const dom = parseHTML('<html><body><div id="mount"></div></body></html>');
        const {document, window} = dom;
        Object.defineProperty(window, 'innerWidth', {configurable: true, value: 360});
        Object.defineProperty(window, 'innerHeight', {configurable: true, value: 400});
        const raf = (cb: FrameRequestCallback) => {
            queueMicrotask(() => cb(0));
            return 1;
        };
        Object.defineProperty(window, 'requestAnimationFrame', {configurable: true, value: raf});
        Object.defineProperty(window, 'getComputedStyle', {
            configurable: true,
            value: () => ({transitionDelay: '0s', transitionDuration: '0s', animationDelay: '0s', animationDuration: '0s', transitionProperty: 'none'}),
        });
        for (const [k, v] of Object.entries({document, window, HTMLElement: window.HTMLElement, Node: window.Node, Event: window.Event, requestAnimationFrame: raf})) {
            vi.stubGlobal(k, v);
        }

        const disabled = ref(false);
        const showAfter = ref(200);
        const hideAfter = ref(0);
        const enterable = ref(true);
        const showArrow = ref(true);
        const placement = ref<'top' | 'top-start' | 'top-end' | 'bottom' | 'bottom-start' | 'bottom-end'>('top');
        const effect = ref<'light' | 'dark'>('light');
        const tooltipApi = ref<UiTooltipInstance>();

        const Host = defineComponent({
            setup() {
                return () => h(UiTooltip, {
                    ref: tooltipApi,
                    disabled: disabled.value,
                    showAfter: showAfter.value,
                    hideAfter: hideAfter.value,
                    enterable: enterable.value,
                    showArrow: showArrow.value,
                    placement: placement.value,
                    effect: effect.value,
                    popperClass: 'custom-tip',
                }, {
                    default: () => h('button', {id: 'trig', type: 'button'}, 'Trigger'),
                    content: () => h('span', {id: 'tip-body'}, [h('button', {id: 'inside-btn'}, 'Action')]),
                });
            },
        });

        const renderer = createLinkedomMount(dom);
        const app = renderer.createApp(Host);
        app.mount(document.getElementById('mount') as unknown as HTMLElement);
        await nextTick();

        const flush = async () => {
            await nextTick();
            await Promise.resolve();
            await Promise.resolve();
            await nextTick();
        };
        const triggerWrap = document.querySelector('.ui-tooltip-trigger') as unknown as HTMLElement;
        const triggerBtn = document.getElementById('trig') as unknown as HTMLElement;
        let mockRect = {top: 100, bottom: 130, left: 100, right: 160, width: 60, height: 30};
        const visibilityDuringMeasure: string[] = [];
        triggerBtn.getBoundingClientRect = () => {
            const currentPopper = document.querySelector('.ui-tooltip-popper') as unknown as HTMLElement | null;
            if (currentPopper) visibilityDuringMeasure.push(currentPopper.style.getPropertyValue('visibility'));
            return mockRect as DOMRect;
        };

        // 1. Hover with showAfter delay: leaving before delay cancels showTimer cleanly
        triggerBtn.setAttribute('aria-describedby', 'existing-desc');
        triggerWrap.dispatchEvent(new window.Event('mouseenter'));
        triggerWrap.dispatchEvent(new window.Event('mouseleave'));
        await vi.advanceTimersByTimeAsync(250);
        await nextTick();
        expect(document.querySelector('.ui-tooltip-popper')).toBeNull();

        // Hover and let showAfter elapse: hidden before positioning completes, visible & linked after
        triggerWrap.dispatchEvent(new window.Event('mouseenter'));
        expect(document.querySelector('.ui-tooltip-popper')).toBeNull();
        await vi.advanceTimersByTimeAsync(200);
        await nextTick();
        let popper = document.querySelector('.ui-tooltip-popper') as unknown as HTMLElement;
        expect(popper).not.toBeNull();
        expect(visibilityDuringMeasure[0]).toBe('hidden');
        const tooltipId = popper.getAttribute('id');
        expect(tooltipId).toBeTruthy();
        expect(triggerBtn.getAttribute('aria-describedby')).toBe(`existing-desc ${tooltipId}`);
        expect(popper.style.getPropertyValue('visibility')).toBe('visible');
        expect(popper.getAttribute('data-popper-placement')).toBe('top');
        expect(popper.querySelector('.el-popper__arrow')).not.toBeNull();

        // 2. Leave trigger -> enter popper (enterable=true keeps it alive!)
        triggerWrap.dispatchEvent(new window.Event('mouseleave'));
        popper.dispatchEvent(new window.Event('mouseenter'));
        await vi.advanceTimersByTimeAsync(100);
        await nextTick();
        expect(document.querySelector('.ui-tooltip-popper')).not.toBeNull();

        // 3. Popper focusout to sibling inside popper keeps alive; focusout outside schedules hide
        const insideBtn = document.getElementById('inside-btn') as unknown as HTMLElement;
        const focusStay = Object.assign(new window.Event('focusout'), {relatedTarget: insideBtn});
        popper.dispatchEvent(focusStay);
        await vi.advanceTimersByTimeAsync(100);
        expect(document.querySelector('.ui-tooltip-popper')).not.toBeNull();

        const focusOut = Object.assign(new window.Event('focusout'), {relatedTarget: document.body});
        popper.dispatchEvent(focusOut);
        await vi.advanceTimersByTimeAsync(100);
        await nextTick();
        expect(document.querySelector('.ui-tooltip-popper')).toBeNull();
        expect(triggerBtn.getAttribute('aria-describedby')).toBe('existing-desc');
        triggerBtn.removeAttribute('aria-describedby');

        // 4. Trigger focusin -> immediate show (showAfter=0) + dark effect + top-start near top edge flips to bottom-start
        showAfter.value = 0;
        effect.value = 'dark';
        placement.value = 'top-start';
        mockRect = {top: 2, bottom: 24, left: 10, right: 70, width: 60, height: 22};
        await nextTick();
        triggerWrap.dispatchEvent(new window.Event('focusin'));
        await nextTick();
        await nextTick();
        popper = document.querySelector('.ui-tooltip-popper') as unknown as HTMLElement;
        expect(popper).not.toBeNull();
        expect(popper.getAttribute('data-popper-placement')).toBe('bottom-start');
        // Non-Escape key does not close; Escape key closes
        document.dispatchEvent(Object.assign(new window.Event('keydown'), {key: 'Enter'}));
        expect(document.querySelector('.ui-tooltip-popper')).not.toBeNull();
        document.dispatchEvent(Object.assign(new window.Event('keydown'), {key: 'Escape'}));
        await flush();
        expect(document.querySelector('.ui-tooltip-popper')).toBeNull();
        expect(triggerBtn.getAttribute('aria-describedby')).toBeNull();

        // 5. bottom-end near bottom edge flips to top-end; trigger focusout to popper keeps open; popper leave hides
        placement.value = 'bottom-end';
        showArrow.value = false;
        mockRect = {top: 370, bottom: 398, left: 280, right: 350, width: 70, height: 28};
        await nextTick();
        triggerWrap.dispatchEvent(new window.Event('mouseenter'));
        await nextTick();
        await nextTick();
        popper = document.querySelector('.ui-tooltip-popper') as unknown as HTMLElement;
        expect(popper.getAttribute('data-popper-placement')).toBe('top-end');
        triggerWrap.dispatchEvent(Object.assign(new window.Event('focusout'), {relatedTarget: popper}));
        await vi.advanceTimersByTimeAsync(100);
        expect(document.querySelector('.ui-tooltip-popper')).not.toBeNull();
        popper.dispatchEvent(new window.Event('mouseleave'));
        await vi.advanceTimersByTimeAsync(100);
        await nextTick();
        expect(document.querySelector('.ui-tooltip-popper')).toBeNull();

        // 6. enterable=false hides immediately on trigger leave and ignores popper enter/leave
        enterable.value = false;
        await nextTick();
        triggerWrap.dispatchEvent(new window.Event('mouseenter'));
        await nextTick();
        await nextTick();
        popper = document.querySelector('.ui-tooltip-popper') as unknown as HTMLElement;
        popper.dispatchEvent(new window.Event('mouseenter'));
        popper.dispatchEvent(new window.Event('mouseleave'));
        triggerWrap.dispatchEvent(new window.Event('mouseleave'));
        await flush();
        expect(document.querySelector('.ui-tooltip-popper')).toBeNull();

        // 7. disabled immediately closes open tooltip and blocks re-opening; expose hide/onClose works
        triggerWrap.dispatchEvent(new window.Event('focusin'));
        await flush();
        expect(document.querySelector('.ui-tooltip-popper')).not.toBeNull();
        disabled.value = true;
        await flush();
        expect(document.querySelector('.ui-tooltip-popper')).toBeNull();
        triggerWrap.dispatchEvent(new window.Event('mouseenter'));
        await flush();
        expect(document.querySelector('.ui-tooltip-popper')).toBeNull();
        disabled.value = false;
        await flush();
        triggerWrap.dispatchEvent(new window.Event('mouseenter'));
        await flush();
        triggerBtn.removeAttribute('aria-describedby');
        tooltipApi.value?.onClose();
        await flush();
        expect(document.querySelector('.ui-tooltip-popper')).toBeNull();

        // 8. Re-open then immediate hide before nextTick (updatePosition early return), plus focusout within trigger + outside + unmount
        enterable.value = true;
        await flush();
        triggerWrap.dispatchEvent(new window.Event('focusin'));
        tooltipApi.value?.hide();
        await flush();
        expect(document.querySelector('.ui-tooltip-popper')).toBeNull();
        triggerWrap.dispatchEvent(new window.Event('focusin'));
        await nextTick();
        triggerWrap.dispatchEvent(Object.assign(new window.Event('focusout'), {relatedTarget: triggerBtn}));
        await vi.advanceTimersByTimeAsync(100);
        expect(document.querySelector('.ui-tooltip-popper')).not.toBeNull();
        triggerWrap.dispatchEvent(Object.assign(new window.Event('focusout'), {relatedTarget: document.body}));
        await vi.advanceTimersByTimeAsync(100);
        await nextTick();
        expect(document.querySelector('.ui-tooltip-popper')).toBeNull();
        // Empty trigger slot fallback (no firstElementChild)
        triggerBtn.remove();
        triggerWrap.getBoundingClientRect = () => mockRect as DOMRect;
        triggerWrap.dispatchEvent(new window.Event('mouseenter'));
        await nextTick();
        await nextTick();
        expect(document.querySelector('.ui-tooltip-popper')).not.toBeNull();
        app.unmount();
    });
});

describe('Wave 2 Userscript lazy pako inflate', () => {
    it('defers pako inflate of zhCNMessages and site-adaptation JSON until first access', async () => {
        const {createUserscriptCatalogCompressionPlugin} = await import('@/userscript/vite.config');
        const {decodeUserscriptData} = await import('@/userscript/dataEncoding');
        const {ungzip} = await import('pako');
        const {transformWithEsbuild} = await import('vite-userscript');
        const defaultMsgData = await import('@/userscript/defaultMessageData');

        const plugin = createUserscriptCatalogCompressionPlugin() as unknown as {
            resolveId: (source: string, importer: string) => string | null;
            load: (id: string) => Promise<string | null>;
            transform: (code: string, id: string) => {code: string; map: null} | null;
        };

        // 1. zhCNMessages: 0 inflate calls on module evaluation; 1 inflate call on first property access
        const zhId = plugin.resolveId('./messages/zh-CN', resolve(process.cwd(), 'src/core/i18n/index.ts'))!;
        const zhSrc = (await plugin.load(zhId))!;
        const zhCjs = await transformWithEsbuild(zhSrc, 'lazy-zh.js', {format: 'cjs', target: 'es2018'});
        const inflateZh = vi.fn((bytes: Uint8Array) => ungzip(bytes, {to: 'string'}));
        const zhRealm = {
            module: {exports: {} as {zhCNMessages: Record<string, string>}},
            require: (id: string) => {
                if (id === '@/userscript/pakoRuntime') return {inflateWithPako: inflateZh};
                if (id === '@/userscript/dataEncoding') return {decodeUserscriptData};
                if (id === '@/userscript/defaultMessageData') return defaultMsgData;
                throw new Error(`Unexpected import: ${id}`);
            },
        };
        expect(defaultMsgData.readDefaultMessageKeys()).toBeUndefined();
        runInNewContext(zhCjs.code, zhRealm, {timeout: 5000});
        expect(inflateZh).not.toHaveBeenCalled();
        // Calling readDefaultMessageKeys triggers lazy inflation once and populates keys
        const lazyKeys = defaultMsgData.readDefaultMessageKeys();
        expect(lazyKeys?.length).toBeGreaterThan(100);
        expect(inflateZh).toHaveBeenCalledTimes(1);
        expect(defaultMsgData.readDefaultMessageKeys()).toBe(lazyKeys);
        expect(typeof zhRealm.module.exports.zhCNMessages['common.brand']).toBe('string');
        expect(Object.keys(zhRealm.module.exports.zhCNMessages).length).toBeGreaterThan(100);
        expect(inflateZh).toHaveBeenCalledTimes(1);

        // 2. Site catalog JSON (array + object): 0 inflate calls on module evaluation; 1 on first access
        for (const name of ['established', 'profiles'] as const) {
            const catId = plugin.resolveId(`./catalog/${name}.json`, resolve(process.cwd(), 'src/core/site-adaptation/catalog.ts'))!;
            const catSrc = (await plugin.load(catId))!;
            const catCjs = await transformWithEsbuild(catSrc, `lazy-${name}.js`, {format: 'cjs', target: 'es2018'});
            const inflateCat = vi.fn((bytes: Uint8Array) => ungzip(bytes, {to: 'string'}));
            const catRealm = {
                module: {exports: {} as {default: unknown}},
                require: (id: string) => {
                    if (id === '@/userscript/pakoRuntime') return {inflateWithPako: inflateCat};
                    if (id === '@/userscript/dataEncoding') return {decodeUserscriptData};
                    throw new Error(`Unexpected import: ${id}`);
                },
            };
            runInNewContext(catCjs.code, catRealm, {timeout: 5000});
            expect(inflateCat).not.toHaveBeenCalled();
            if (name === 'established') {
                expect(Array.isArray(catRealm.module.exports.default)).toBe(true);
                expect((catRealm.module.exports.default as unknown[]).length).toBeGreaterThan(0);
            } else {
                expect(Object.keys(catRealm.module.exports.default as Record<string, unknown>).length).toBeGreaterThan(0);
            }
            expect(inflateCat).toHaveBeenCalledTimes(1);
        }

        // 3. catalog.ts transform turns eager top-level spreads into lazy getter + Set proxy
        const catalogPath = resolve(process.cwd(), 'src/core/site-adaptation/catalog.ts');
        const catalogSrc = readFileSync(catalogPath, 'utf8');
        const transformed = plugin.transform(catalogSrc, catalogPath);
        expect(transformed).not.toBeNull();
        expect(transformed!.code).toContain('get rules()');
        expect(transformed!.code).toContain('new Proxy(new Set<string>()');
    }, 30_000);
});

describe('Wave 2 pageActions lazy domain binding cancellation & public-suffix edge cases', () => {
    it('aborts cleanly when invalidated during lazy domain lookup in hydrate() and target(), and maps bare public suffix to empty domain', async () => {
        const {createPopupPageActions} = await import('@/src/app/popup/pageActions');
        const cfg = new Config();
        const state = {
            tabId: null as number | null,
            url: '',
            domain: '',
            translated: false,
            busy: false,
            savingRule: false,
        };
        const send = vi.fn(async () => ({status: 'success', isTranslated: false}));
        let invalidateAfterGetTab = false;
        let activeTab: {id: number; url: string} = {id: 11, url: 'https://co.uk/'};
        const actions = createPopupPageActions({
            state,
            config: () => cfg,
            active: () => true,
            warning: () => '',
            getTab: async () => {
                if (invalidateAfterGetTab) {
                    actions.invalidate();
                }
                return activeTab;
            },
            send,
            persistRule: async () => undefined,
            notice: vi.fn(),
            close: vi.fn(),
            translate: k => k,
            thunderbird: false,
        });

        // 1. Bare public suffix URL avoids eager tldts on read, then rejects and clears domain on write
        await actions.hydrate();
        expect(state.tabId).toBe(11);
        expect(state.domain).toBe('co.uk');
        await actions.setAlways(true);
        expect(state.domain).toBe('');

        // 2. Multi-label TLD matches configured canonical domain on read without loading tldts
        cfg.alwaysTranslateDomains = ['bbc.co.uk'];
        activeTab = {id: 12, url: 'https://news.bbc.co.uk/article'};
        await actions.hydrate();
        expect(state.tabId).toBe(12);
        expect(state.domain).toBe('bbc.co.uk');

        // 3. Invalidation mid-getTab during hydrate() aborts without sending getFullPageTranslationState
        send.mockClear();
        invalidateAfterGetTab = true;
        await actions.hydrate();
        expect(state.tabId).toBeNull();
        expect(send).not.toHaveBeenCalled();

        // 3. Invalidation mid-bindTab during target() (when state.tabId is null) aborts without sending translate
        send.mockClear();
        await actions.toggle();
        expect(send).not.toHaveBeenCalled();
    });
});
