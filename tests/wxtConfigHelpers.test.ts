/**
 * @file tests/wxtConfigHelpers.test.ts
 * 文件职责：验证从 wxt.config.ts 拆出的清单、Vite/Rolldown 优化与产物资源辅助模块的行为等价性与重导出完整性。
 * 主要内容：覆盖 Safari/Firefox/Chrome 清单片段、ONNX 变体、非字符转义、Chrome ZIP 校验、体积预算精确值与所有 wxt.config.ts 重导出标识。
 * 模块边界：纯构建配置辅助模块单测，不启动完整 WXT/Vite 扩展打包流程。
 */
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import JSZip from 'jszip';
import {build as viteBuild, type Plugin} from 'vite';
import {afterEach, describe, expect, it} from 'vitest';
import * as wxtConfig from '@/wxt.config';
import * as manifestHelpers from '@/scripts/testing/wxt-manifest-helpers';
import * as viteHelpers from '@/scripts/testing/wxt-vite-helpers';
import * as assetHelpers from '@/scripts/testing/wxt-asset-helpers';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, {recursive: true, force: true});
    }
});

describe('wxt.config extracted helpers', () => {
    it('wxt.config.ts 保持全部历史导出并与拆分模块引用一致', () => {
        expect(wxtConfig.resolveOnnxWasmVariant).toBe(manifestHelpers.resolveOnnxWasmVariant);
        expect(wxtConfig.createSafariBackgroundPage).toBe(manifestHelpers.createSafariBackgroundPage);
        expect(wxtConfig.configureSafariBackgroundPage).toBe(manifestHelpers.configureSafariBackgroundPage);
        expect(wxtConfig.configureSafariManifest).toBe(manifestHelpers.configureSafariManifest);
        expect(wxtConfig.configureStableContentUiResources).toBe(manifestHelpers.configureStableContentUiResources);
        expect(wxtConfig.assertNoSafariDisallowedOutputAssets).toBe(assetHelpers.assertNoSafariDisallowedOutputAssets);
        expect(wxtConfig.finalizeExtensionZip).toBe(assetHelpers.finalizeExtensionZip);
        expect(wxtConfig.isFastZipEnabled).toBe(assetHelpers.isFastZipEnabled);
        expect(wxtConfig.pruneSafariDisallowedPublicAssets).toBe(assetHelpers.pruneSafariDisallowedPublicAssets);
        expect(wxtConfig.safariAboutImagesStubBuildPlugin).toBe(assetHelpers.safariAboutImagesStubBuildPlugin);
        expect(wxtConfig.disabledFluentReadCloudRuntimeStubBuildPlugin).toBe(viteHelpers.disabledFluentReadCloudRuntimeStubBuildPlugin);
        expect(wxtConfig.extendExtensionBackgroundBridgeConfig).toBe(viteHelpers.extendExtensionBackgroundBridgeConfig);
        expect(wxtConfig.remoteConfigStorageBuildPlugin).toBe(viteHelpers.remoteConfigStorageBuildPlugin);
        expect(wxtConfig.extendRemoteConfigBuildConfig).toBe(viteHelpers.extendRemoteConfigBuildConfig);
        expect(wxtConfig.subframePageContextBuildPlugin).toBe(viteHelpers.subframePageContextBuildPlugin);
        expect(wxtConfig.extendSubframePageContextBuildConfig).toBe(viteHelpers.extendSubframePageContextBuildConfig);
        expect(wxtConfig.subframeSiteCatalogBuildPlugin).toBe(viteHelpers.subframeSiteCatalogBuildPlugin);
        expect(wxtConfig.extendSubframeSiteCatalogBuildConfig).toBe(viteHelpers.extendSubframeSiteCatalogBuildConfig);
        expect(wxtConfig.subframeSiteRulesBuildPlugin).toBe(viteHelpers.subframeSiteRulesBuildPlugin);
        expect(wxtConfig.extendSubframeSiteRulesBuildConfig).toBe(viteHelpers.extendSubframeSiteRulesBuildConfig);
        expect(wxtConfig.extendScopedChineseCatalogBuildConfig).toBe(viteHelpers.extendScopedChineseCatalogBuildConfig);
        expect(wxtConfig.pruneEntrypointVitePlugins).toBe(viteHelpers.pruneEntrypointVitePlugins);
        expect(wxtConfig.configureContentScriptVuePlugin).toBe(viteHelpers.configureContentScriptVuePlugin);
        expect(wxtConfig.attachRolldownTransformFilters).toBe(viteHelpers.attachRolldownTransformFilters);
        expect(wxtConfig.groupModuleWorkers).toBe(viteHelpers.groupModuleWorkers);
        expect(wxtConfig.groupContentScriptRuntimes).toBe(viteHelpers.groupContentScriptRuntimes);
        expect(wxtConfig.nonFirefoxThunderbirdStubBuildPlugin).toBe(viteHelpers.nonFirefoxThunderbirdStubBuildPlugin);
        expect(wxtConfig.sharedContentScriptBuildPlugin).toBe(viteHelpers.sharedContentScriptBuildPlugin);
        expect(wxtConfig.configureSharedContentScriptBuild).toBe(viteHelpers.configureSharedContentScriptBuild);
        expect(wxtConfig.configureExtensionUiChunks).toBe(viteHelpers.configureExtensionUiChunks);
        expect(typeof wxtConfig.createExtensionManifest).toBe('function');
    });

    it('清单片段辅助函数按目标浏览器生成精确字段', () => {
        expect(manifestHelpers.resolveOnnxWasmVariant('chrome')).toBe('jspi');
        expect(manifestHelpers.resolveOnnxWasmVariant('edge')).toBe('jspi');
        expect(manifestHelpers.resolveOnnxWasmVariant('firefox')).toBe('asyncify');
        expect(manifestHelpers.resolveOnnxWasmVariant('safari')).toBe('asyncify');
        expect(manifestHelpers.resolveOnnxWasmVariant('thunderbird')).toBe('asyncify');

        expect(manifestHelpers.createChromiumManifest({browser: 'chrome'})).toEqual({
            minimum_chrome_version: '137',
            cross_origin_opener_policy: {value: 'same-origin'},
            cross_origin_embedder_policy: {value: 'credentialless'},
        });
        expect(manifestHelpers.createChromiumManifest({browser: 'edge'})).toEqual({
            minimum_chrome_version: '137',
            cross_origin_opener_policy: {value: 'same-origin'},
            cross_origin_embedder_policy: {value: 'credentialless'},
        });
        expect(manifestHelpers.createChromiumManifest({browser: 'firefox'})).toEqual({});
        expect(manifestHelpers.createChromiumManifest({browser: 'safari'})).toEqual({});

        expect(manifestHelpers.createSafariBackgroundPage({browser: 'chrome', manifestVersion: 3})).toEqual([]);
        const safariPages = manifestHelpers.createSafariBackgroundPage({browser: 'safari', manifestVersion: 2});
        expect(safariPages).toHaveLength(1);
        expect(safariPages[0]!.relativeDest).toBe('safari-background.html');
        expect(safariPages[0]!.contents).toContain('<meta charset="utf-8">');

        const safariManifest = {background: {persistent: false, scripts: ['background.js']}} as {
            background?: {scripts?: string[]; persistent?: boolean; page?: string; service_worker?: string};
        };
        manifestHelpers.configureSafariBackgroundPage({browser: 'safari', manifestVersion: 2}, safariManifest);
        expect(safariManifest.background).toEqual({persistent: false, page: 'safari-background.html'});

        const chromeDrive = manifestHelpers.createGoogleDriveManifest({browser: 'chrome'}, {
            WXT_GOOGLE_CLIENT_ID: 'custom-client-id',
            WXT_EXTENSION_KEY: 'custom-key',
        }) as {oauth2?: {client_id: string}; key?: string};
        expect(chromeDrive.oauth2?.client_id).toBe('custom-client-id');
        expect(chromeDrive.key).toBe('custom-key');
        expect(manifestHelpers.createGoogleDriveManifest({browser: 'firefox'})).toEqual({});
        expect(manifestHelpers.resolveGoogleDriveWebClientId({WXT_GOOGLE_WEB_CLIENT_ID: '  custom-web-client  '})).toBe('custom-web-client');
        expect(manifestHelpers.resolveGoogleDriveWebClientId({})).toBe('');
        expect(manifestHelpers.resolveOneDriveClientId({WXT_ONEDRIVE_CLIENT_ID: '  onedrive-client-id  '})).toBe('onedrive-client-id');
        expect(manifestHelpers.resolveOneDriveClientId({})).toBe('');
        expect(manifestHelpers.resolveDropboxAppKey({WXT_DROPBOX_APP_KEY: '  dropbox-app-key  '})).toBe('dropbox-app-key');
        expect(manifestHelpers.resolveDropboxAppKey({})).toBe('');

        const firefox = manifestHelpers.createFirefoxManifest({browser: 'firefox'}) as {
            optional_permissions?: string[];
            browser_specific_settings?: {
                gecko?: {
                    strict_min_version?: string;
                    data_collection_permissions?: {required?: string[]; optional?: string[]};
                };
            };
        };
        expect(firefox.optional_permissions).toEqual(['downloads']);
        expect(firefox.browser_specific_settings?.gecko?.strict_min_version).toBe('140.0');
        expect(firefox.browser_specific_settings?.gecko?.data_collection_permissions).toEqual({
            required: ['websiteContent', 'authenticationInfo', 'personalCommunications'],
        });

        const safari = manifestHelpers.createSafariManifest({browser: 'safari', manifestVersion: 2}) as {
            commands?: Record<string, {description: string}>;
            optional_permissions?: string[];
            browser_specific_settings?: {safari?: {strict_min_version?: string}};
        };
        expect(safari.browser_specific_settings?.safari?.strict_min_version).toBe('26.0');
        expect(safari.commands).toEqual({
            _execute_browser_action: {description: '__MSG_commandOpenPopup__'},
            'toggle-page-translation': {description: '__MSG_commandTogglePageTranslation__'},
        });
        expect(Array.isArray(safari.optional_permissions)).toBe(true);
        expect(safari.optional_permissions!.length).toBeGreaterThan(0);
        expect(manifestHelpers.SAFARI_HOST_PERMISSIONS).toEqual(['<all_urls>']);

        const safariPost = {
            options_ui: {page: 'options.html', open_in_tab: true},
            browser_action: {default_popup: 'popup.html', default_title: '__MSG_extensionToolbarTitle__'},
            content_scripts: [
                {matches: ['https://*.mail.163.com/*'], all_frames: true, match_about_blank: true, js: ['content-scripts/neteaseMailFrame.js']},
                {matches: ['<all_urls>'], world: 'MAIN', js: ['content-scripts/shadowBridge.js']},
            ],
        };
        manifestHelpers.configureSafariManifest({browser: 'safari', manifestVersion: 2}, safariPost);
        expect(safariPost.options_ui).toEqual({page: 'options.html'});
        expect(safariPost.browser_action).toMatchObject({
            default_popup: 'popup.html',
            default_icon: {'16': 'icon/16.png', '32': 'icon/32.png', '48': 'icon/48.png', '64': 'icon/64.png', '128': 'icon/128.png'},
        });
        expect(safariPost.content_scripts[0]).not.toHaveProperty('match_about_blank');
        expect(safariPost.content_scripts[1]).toHaveProperty('world', 'MAIN');

        const nonSafariPost = {options_ui: {page: 'options.html', open_in_tab: true}, content_scripts: [{match_about_blank: true}]};
        manifestHelpers.configureSafariManifest({browser: 'firefox', manifestVersion: 2}, nonSafariPost);
        expect(nonSafariPost.options_ui).toEqual({page: 'options.html', open_in_tab: true});
        expect(nonSafariPost.content_scripts[0]).toHaveProperty('match_about_blank', true);

        const chromeResources = manifestHelpers.createExtensionWebAccessibleResources({browser: 'chrome'}) as Array<{resources: string[]; matches: string[]; use_dynamic_url?: boolean}>;
        const edgeResources = manifestHelpers.createExtensionWebAccessibleResources({browser: 'edge'}) as Array<{resources: string[]; matches: string[]; use_dynamic_url?: boolean}>;
        const safariResources = manifestHelpers.createExtensionWebAccessibleResources({browser: 'safari'}) as Array<{resources: string[]; matches: string[]; use_dynamic_url?: boolean}>;
        const firefoxResources = manifestHelpers.createExtensionWebAccessibleResources({browser: 'firefox'}) as Array<{resources: string[]; matches: string[]; use_dynamic_url?: boolean}>;
        expect(chromeResources[2]!.use_dynamic_url).toBe(true);
        expect(safariResources[2]!.use_dynamic_url).toBeUndefined();
        expect(chromeResources[3]).toEqual({resources: ['content-scripts/chunks/*.js'], matches: ['<all_urls>'], use_dynamic_url: false});
        expect(edgeResources[3]).toEqual({resources: ['content-scripts/chunks/*.js'], matches: ['<all_urls>'], use_dynamic_url: false});
        expect(safariResources[3]).toEqual({resources: ['content-scripts/chunks/*.js'], matches: ['<all_urls>']});
        expect(firefoxResources[3]).toEqual({resources: ['content-scripts/chunks/*.js'], matches: ['<all_urls>']});
    });

    it('escapeExtensionNoncharacters 仅转义 chunk 中的 U+FFFE 与 U+FFFF', () => {
        const plugin = assetHelpers.escapeExtensionNoncharacters();
        expect(plugin.name).toBe('escape-extension-noncharacters');
        const bundle: Record<string, {type: string; code?: string}> = {
            'bg.js': {type: 'chunk', code: 'const a = "\uFFFE\uFFFF";'},
            'clean.js': {type: 'chunk', code: 'const b = "hello";'},
            'style.css': {type: 'asset', code: '\uFFFF'},
        };
        plugin.generateBundle({}, bundle);
        expect(bundle['bg.js']!.code).toBe('const a = "\\uFFFE\\uFFFF";');
        expect(bundle['clean.js']!.code).toBe('const b = "hello";');
        expect(bundle['style.css']!.code).toBe('\uFFFF');
    });

    it('resolveExtensionBuildBudget 按 JSPI / Asyncify 变体执行收紧后的生产预算与开发预算', () => {
        expect(assetHelpers.resolveExtensionBuildBudget('chrome', true, false)).toBe(70_000_000);
        expect(assetHelpers.resolveExtensionBuildBudget('chrome', true, true)).toBe(170_000_000);
        expect(assetHelpers.resolveExtensionBuildBudget('chrome', false)).toBe(48_000_000);
        expect(assetHelpers.resolveExtensionBuildBudget('edge', false)).toBe(48_000_000);
        expect(assetHelpers.resolveExtensionBuildBudget('firefox', false)).toBe(57_000_000);
        expect(assetHelpers.resolveExtensionBuildBudget('safari', false)).toBe(57_000_000);
        expect(assetHelpers.resolveExtensionBuildBudget('chrome', false)).toBeLessThan(
            assetHelpers.resolveExtensionBuildBudget('firefox', false),
        );
    });

    it('pruneSafariDisallowedPublicAssets 仅在 Safari 构建中剔除赞赏二维码 misc/approve.jpg，保留其他平台', () => {
        const safariFiles = [
            {relativeDest: 'icon/128.png'},
            {relativeDest: 'misc/approve.jpg'},
            {relativeDest: 'misc\\approve.jpg'},
            {relativeDest: '/misc/approve.jpg'},
            {relativeDest: 'misc/other.png'},
        ];
        assetHelpers.pruneSafariDisallowedPublicAssets('safari', safariFiles);
        expect(safariFiles.map(file => file.relativeDest)).toEqual(['icon/128.png', 'misc/other.png']);

        for (const browser of ['chrome', 'edge', 'firefox']) {
            const otherFiles = [
                {relativeDest: 'icon/128.png'},
                {relativeDest: 'misc/approve.jpg'},
            ];
            assetHelpers.pruneSafariDisallowedPublicAssets(browser, otherFiles);
            expect(otherFiles.map(file => file.relativeDest)).toEqual(['icon/128.png', 'misc/approve.jpg']);
        }
    });

    it('safariAboutImagesStubBuildPlugin 与 assertNoSafariDisallowedOutputAssets 阻止赞赏与微信二维码进入 Safari 产物', () => {
        const stubPlugin = assetHelpers.safariAboutImagesStubBuildPlugin();
        expect(stubPlugin.name).toBe('fluentread-safari-about-images-stub');
        const resolvedRel = stubPlugin.resolveId('./aboutImages', '/repo/src/app/options/OptionsApp.vue?vue&type=script');
        expect(resolvedRel).toBe('\0fluentread-safari-about-images-stub');
        expect(stubPlugin.resolveId('@/src/app/options/aboutImages')).toBe('\0fluentread-safari-about-images-stub');
        expect(stubPlugin.resolveId('./aboutImages', '/repo/src/app/popup/PopupApp.vue')).toBeNull();
        expect(stubPlugin.resolveId('./other', '/repo/src/app/options/OptionsApp.vue')).toBeNull();
        const stubCode = stubPlugin.load(resolvedRel!);
        expect(stubCode).toContain('export function getSupportImageUrl() { return ""; }');
        expect(stubCode).toContain('export function getContactImageUrl() { return ""; }');
        expect(stubPlugin.load('\0other')).toBeNull();

        const cleanDir = createTempDir('fluentread-safari-clean-');
        mkdirSync(join(cleanDir, 'assets'), {recursive: true});
        writeFileSync(join(cleanDir, 'assets', 'icon.png'), 'ok');
        expect(() => assetHelpers.assertNoSafariDisallowedOutputAssets('safari', cleanDir)).not.toThrow();

        const leakedContactDir = createTempDir('fluentread-safari-contact-');
        mkdirSync(join(leakedContactDir, 'assets'), {recursive: true});
        writeFileSync(join(leakedContactDir, 'assets', 'wechat-contact-4zAM1Vue.jpg'), 'qr');
        expect(() => assetHelpers.assertNoSafariDisallowedOutputAssets('safari', leakedContactDir))
            .toThrow(/wechat-contact-4zAM1Vue\.jpg/u);
        // 非 Safari 平台允许保留联系与赞赏二维码
        expect(() => assetHelpers.assertNoSafariDisallowedOutputAssets('chrome', leakedContactDir)).not.toThrow();

        const leakedApproveDir = createTempDir('fluentread-safari-approve-');
        mkdirSync(join(leakedApproveDir, 'misc'), {recursive: true});
        writeFileSync(join(leakedApproveDir, 'misc', 'approve.jpg'), 'qr');
        expect(() => assetHelpers.assertNoSafariDisallowedOutputAssets('safari', leakedApproveDir))
            .toThrow(/misc\/approve\.jpg/u);
    });

    it('finalizeExtensionZip 验证 Chrome ZIP 固定身份并清理旧 store 包', async () => {
        const dir = createTempDir('fluentread-zip-finalize-');
        const zipPath = join(dir, 'fluent-read-0.0.42-chrome.zip');
        const oldStoreZip = join(dir, 'fluent-read-0.0.42-chrome-store.zip');

        const validZip = new JSZip();
        validZip.file('manifest.json', JSON.stringify({name: 'FluentRead', key: 'MIIBIjANBgkqh'}));
        writeFileSync(zipPath, await validZip.generateAsync({type: 'nodebuffer'}));
        writeFileSync(oldStoreZip, 'legacy-store-package');

        await assetHelpers.finalizeExtensionZip('chrome', zipPath);
        expect(existsSync(oldStoreZip)).toBe(false);

        // 非 Chrome 浏览器直接跳过
        await expect(assetHelpers.finalizeExtensionZip('firefox', join(dir, 'missing.zip'))).resolves.toBeUndefined();

        // 缺少 key 的 Chrome ZIP 必须拒绝
        const noKeyZip = new JSZip();
        noKeyZip.file('manifest.json', JSON.stringify({name: 'FluentRead'}));
        const badZipPath = join(dir, 'bad.zip');
        writeFileSync(badZipPath, await noKeyZip.generateAsync({type: 'nodebuffer'}));
        await expect(assetHelpers.finalizeExtensionZip('chrome', badZipPath)).rejects.toThrow(/key/u);
    });

    it('Vite/Rolldown 辅助插件按入口组正确路由、裁剪、挂接过滤器与拆分扩展 UI 块', () => {
        const remoteConfig: {plugins?: unknown[]} = {plugins: []};
        viteHelpers.extendRemoteConfigBuildConfig([{type: 'popup'}], remoteConfig);
        expect(remoteConfig.plugins).toHaveLength(1);

        const namelessContentRemote: {plugins?: unknown[]} = {plugins: []};
        viteHelpers.extendRemoteConfigBuildConfig([{type: 'content-script'}], namelessContentRemote);
        expect(namelessContentRemote.plugins).toHaveLength(1);

        const contentRemote: {plugins?: unknown[]} = {plugins: []};
        viteHelpers.extendRemoteConfigBuildConfig([{type: 'content-script', name: 'content'}], contentRemote);
        expect(contentRemote.plugins).toHaveLength(1);

        const mixedConfig: {plugins?: unknown[]} = {plugins: []};
        viteHelpers.extendRemoteConfigBuildConfig([{type: 'background'}], mixedConfig);
        expect(mixedConfig.plugins).toHaveLength(0);

        for (const name of ['bilibiliCaptionBridge', 'shadowBridge', 'xVideoBridge', 'youtubeBridge', 'youtubeEmbedBridge', 'videoPcmWorklet']) {
            const type = name === 'videoPcmWorklet' ? 'unlisted-script' : 'content-script';
            const bridgeRemote: {plugins?: unknown[]} = {plugins: []};
            viteHelpers.extendRemoteConfigBuildConfig([{type, name}], bridgeRemote);
            expect(bridgeRemote.plugins).toEqual([]);

            const bridgeCatalog: {plugins?: unknown[]} = {plugins: []};
            viteHelpers.extendScopedChineseCatalogBuildConfig([{type, name}], bridgeCatalog);
            expect(bridgeCatalog.plugins).toEqual([]);
        }

        const pluginList = {
            plugins: [
                {name: 'vite:vue'},
                {name: 'fluentread-shared-onnx'},
                {name: 'fluentread-kokoro-transformers'},
                {name: 'fluentread-transformers-v3-slim'},
                {name: 'fluentread-kokoro-phonemizer'},
                {name: 'fluentread-fontkit-slim'},
                {name: 'fluentread-pdfjs-modern'},
                {name: 'fluentread-pdflib-standard-fonts-slim'},
                {name: 'wllama-static-extension-worker'},
                {name: 'fluentread-pinned-pdfjs-bidi'},
                {name: 'fluentread-entities-slim'},
                {name: 'fluentread-defuddle-entity-decoder', transform: () => null},
                {name: 'fluentread-dictionary-script-wasm'},
                {name: 'fluentread-deeplx-runtime-fetch'},
                {name: 'fluentread-pdflib-pako-dedup'},
                {name: 'fluentread-deferred-franc-models'},
                {name: 'fluentread-non-firefox-thunderbird-stub'},
                {name: 'fluentread-disabled-fluentread-cloud-runtime-stub'},
                {name: 'fluentread-extension-csp-vendor'},
                {name: 'fluentread-tldts-no-inline'},
                {name: 'keep-me'},
            ],
        };
        viteHelpers.pruneEntrypointVitePlugins([{type: 'background', name: 'background'}], pluginList);
        expect(pluginList.plugins.map(p => (p as {name: string}).name)).toEqual([
            'fluentread-dictionary-script-wasm',
            'fluentread-deeplx-runtime-fetch',
            'fluentread-pdflib-pako-dedup',
            'fluentread-deferred-franc-models',
            'fluentread-non-firefox-thunderbird-stub',
            'fluentread-disabled-fluentread-cloud-runtime-stub',
            'fluentread-extension-csp-vendor',
            'fluentread-tldts-no-inline',
            'keep-me',
        ]);

        const youtubeEmbedPlugins = {
            plugins: [
                {name: 'vite:vue'},
                {name: 'fluentread-deferred-franc-models'},
                {name: 'escape-extension-noncharacters'},
                {name: 'fluentread-extension-csp-vendor'},
                {name: 'fluentread-entities-slim'},
                {name: 'fluentread-tldts-no-inline'},
                {name: 'fluentread-subframe-site-rules'},
                {name: 'fluentread-subframe-page-context'},
                {name: 'fluentread-scoped-chinese-catalog'},
                {name: 'fluentread-remote-config-storage'},
                {name: 'fluentread-defuddle-entity-decoder'},
            ],
        };
        viteHelpers.pruneEntrypointVitePlugins([{type: 'content-script', name: 'youtubeEmbed'}], youtubeEmbedPlugins);
        expect(youtubeEmbedPlugins.plugins.map(p => (p as {name: string}).name)).toEqual([
            'vite:vue',
            'fluentread-deferred-franc-models',
            'escape-extension-noncharacters',
        ]);

        const contentTldtsPlugins = {
            plugins: [{name: 'fluentread-tldts-no-inline'}, {name: 'keep-me'}],
        };
        viteHelpers.pruneEntrypointVitePlugins([{type: 'content-script', name: 'content'}], contentTldtsPlugins);
        expect(contentTldtsPlugins.plugins.map(p => (p as {name: string}).name)).toEqual(['keep-me']);

        const bridgePlugins = {
            plugins: [
                {name: 'vite:vue'},
                {name: 'fluentread-deferred-franc-models'},
                {name: 'fluentread-extension-csp-vendor'},
                {name: 'fluentread-dictionary-script-wasm'},
                {name: 'fluentread-entities-slim'},
                {name: 'escape-extension-noncharacters'},
            ],
        };
        viteHelpers.pruneEntrypointVitePlugins([{type: 'content-script', name: 'youtubeBridge'}], bridgePlugins);
        expect(bridgePlugins.plugins.map(p => (p as {name: string}).name)).toEqual(['escape-extension-noncharacters']);

        const filterTarget = {
            plugins: [
                {name: 'fluentread-defuddle-entity-decoder', transform: (code: string) => code},
                {name: 'fluentread-extension-csp-vendor', load: () => null, transform: (code: string) => code},
                {name: 'fluentread-dictionary-script-wasm', transform: (code: string) => code},
                {name: 'fluentread-worker-preload', resolveId: () => null, load: () => null},
                {name: 'fluentread-shared-onnx', resolveId: () => null},
                {name: 'fluentread-popup-craft-skin-split', resolveId: () => null, load: () => null},
                {name: 'fluentread-shared-content-scripts', resolveId: {order: 'pre', handler: () => null}, load: {order: 'pre', handler: () => null}, transform: {order: 'pre', handler: () => null}},
                {name: 'fluentread-non-firefox-thunderbird-stub', resolveId: () => null, load: () => null},
                {name: 'fluentread-transformers-v3-slim', resolveId: () => null, load: () => null},
                {name: 'fluentread-subframe-site-catalog', resolveId: () => null, load: () => null},
                {name: 'fluentread-extension-shared-content-bridge', resolveId: () => null},
            ],
        };
        viteHelpers.attachRolldownTransformFilters(filterTarget);
        const transformedDefuddle = filterTarget.plugins[0] as unknown as {transform: {filter: {id: RegExp}; handler: unknown}};
        expect(transformedDefuddle.transform.filter.id).toBeInstanceOf(RegExp);
        expect(typeof transformedDefuddle.transform.handler).toBe('function');

        const transformedCsp = filterTarget.plugins[1] as unknown as {load: {filter: {id: RegExp}; handler: unknown}; transform: {filter: {id: RegExp}; handler: unknown}};
        expect(transformedCsp.load.filter.id.test('/app/node_modules/pdfjs-dist/build/pdf.worker.min.mjs?url')).toBe(true);
        expect(transformedCsp.load.filter.id.test('/app/src/app/popup/main.ts')).toBe(false);
        expect(transformedCsp.transform.filter.id.test('/app/node_modules/pdfjs-dist/legacy/build/pdf.mjs')).toBe(true);
        expect(transformedCsp.transform.filter.id.test('/app/node_modules/jszip/dist/jszip.min.js')).toBe(true);
        expect(transformedCsp.transform.filter.id.test('/app/node_modules/@vue/runtime-dom/dist/runtime-dom.esm-bundler.js')).toBe(true);
        expect(transformedCsp.transform.filter.id.test('/app/node_modules/zod/v4/core/schemas.js')).toBe(false);
        expect(transformedCsp.transform.filter.id.test('/app/src/app/popup/main.ts')).toBe(false);

        const transformedDict = filterTarget.plugins[2] as unknown as {transform: {filter: {id: RegExp}; handler: unknown}};
        expect(transformedDict.transform.filter.id.test('/app/node_modules/@jitl/quickjs-wasmfile-release-sync/dist/index.mjs')).toBe(true);
        expect(transformedDict.transform.filter.id.test('/app/src/app/popup/main.ts')).toBe(false);

        const transformedWorkerPreload = filterTarget.plugins[3] as unknown as {resolveId: {filter: {id: RegExp}}; load: {filter: {id: RegExp}}};
        expect(transformedWorkerPreload.resolveId.filter.id.test('\0vite/preload-helper.js')).toBe(true);
        expect(transformedWorkerPreload.resolveId.filter.id.test('./other.ts')).toBe(false);
        expect(transformedWorkerPreload.load.filter.id.test('vite/preload-helper.js')).toBe(true);

        const transformedOnnx = filterTarget.plugins[4] as unknown as {resolveId: {filter: {id: RegExp}}};
        expect(transformedOnnx.resolveId.filter.id.test('onnxruntime-web/webgpu')).toBe(true);
        expect(transformedOnnx.resolveId.filter.id.test('vue')).toBe(false);

        const transformedSkin = filterTarget.plugins[5] as unknown as {resolveId: {filter: {id: RegExp}}; load: {filter: {id: RegExp}}};
        expect(transformedSkin.resolveId.filter.id.test('popup-skins-themes.css?skin=linen')).toBe(true);
        expect(transformedSkin.resolveId.filter.id.test('popup-skins-themes.css')).toBe(false);
        expect(transformedSkin.load.filter.id.test('\0fluentread-popup-craft-skin:linen.css')).toBe(true);

        const transformedSharedCs = filterTarget.plugins[6] as unknown as {resolveId: {order: string; filter: {id: RegExp}}; load: {order: string; filter: {id: RegExp}}; transform: {order: string; filter: {id: RegExp}}};
        expect(transformedSharedCs.resolveId.order).toBe('pre');
        expect(transformedSharedCs.resolveId.filter.id.test('\0fluentread-shared-entry:core')).toBe(true);
        expect(transformedSharedCs.load.filter.id.test('\0vite/preload-helper.js')).toBe(true);
        expect(transformedSharedCs.transform.filter.id.test('/repo/node_modules/wxt/dist/utils/content-script-ui/shadow-root.mjs')).toBe(true);
        expect(transformedSharedCs.transform.filter.id.test('/repo/src/app/popup/main.ts')).toBe(false);

        const transformedTb = filterTarget.plugins[7] as unknown as {resolveId: {filter: {id: RegExp}}};
        expect(transformedTb.resolveId.filter.id.test('./thunderbirdMessageRuntime')).toBe(true);
        expect(transformedTb.resolveId.filter.id.test('../i18n/messages/thunderbirdPopup.ts?v=1')).toBe(true);
        expect(transformedTb.resolveId.filter.id.test('/repo/src/app/background/thunderbirdMessageRuntime.ts')).toBe(true);
        expect(transformedTb.resolveId.filter.id.test('./other')).toBe(false);
        expect(transformedTb.resolveId.filter.id.test('./config.ts')).toBe(false);

        const transformedTf = filterTarget.plugins[8] as unknown as {resolveId: {filter: {id: RegExp}}};
        for (const matchSpec of [
            '@huggingface/transformers',
            'node:fs',
            'node:stream/promises',
            '@huggingface/jinja',
            '../../pipelines/index.js',
            '../../utils/image.js',
            '../models.js',
            './models/models.js',
            '../registry.js',
            '../tokenizers.js',
            '../processors.js',
            '../image_processors.js',
            '../feature_extractors.js',
            './image.js',
            '/repo/node_modules/@huggingface/transformers-kokoro/src/models/models.js',
        ]) {
            expect(transformedTf.resolveId.filter.id.test(matchSpec), matchSpec).toBe(true);
        }
        for (const skipSpec of ['./other.js', '../config.js', './utils.js', './index.js', './styles.css']) {
            expect(transformedTf.resolveId.filter.id.test(skipSpec), skipSpec).toBe(false);
        }

        const transformedCatalog = filterTarget.plugins[9] as unknown as {resolveId: {filter: {id: RegExp}}};
        expect(transformedCatalog.resolveId.filter.id.test('./established.json')).toBe(true);
        expect(transformedCatalog.resolveId.filter.id.test('./websites.json')).toBe(true);
        expect(transformedCatalog.resolveId.filter.id.test('./profiles.json')).toBe(true);
        expect(transformedCatalog.resolveId.filter.id.test('./package.json')).toBe(false);
        expect(transformedCatalog.resolveId.filter.id.test('./other.json')).toBe(false);

        const transformedBridge = filterTarget.plugins[10] as unknown as {resolveId: {filter: {id: RegExp}}};
        for (const matchBridge of [
            'vue',
            'defuddle',
            'entities',
            'entities/lib/decode.js',
            'entities/lib/esm/escape.js',
            'franc-min',
            '@ctrl/tinycolor',
            '@wxt-dev/storage',
            '@/src/core/config/validation',
            './validation.ts?v=1',
            String.raw`C:\repo\src\shared\text\htmlEntities.ts`,
        ]) {
            expect(transformedBridge.resolveId.filter.id.test(matchBridge), matchBridge).toBe(true);
        }
        for (const skipBridge of [
            './styles.css',
            './App.vue',
            './data.json',
            './icon.png',
            'node_modules/vue/dist/vue.runtime.esm-bundler.js',
            './notInSharedBridge',
        ]) {
            expect(transformedBridge.resolveId.filter.id.test(skipBridge), skipBridge).toBe(false);
        }

        const originalVuePlugin = {name: 'vite:vue', api: {options: {template: undefined}}};
        const contentVueCfg: {plugins?: unknown[]} = {plugins: [{name: 'keep'}, originalVuePlugin]};
        viteHelpers.configureContentScriptVuePlugin([{type: 'content-script', name: 'content'}], contentVueCfg);
        expect(contentVueCfg.plugins![0]).toEqual({name: 'keep'});
        expect(contentVueCfg.plugins![1]).not.toBe(originalVuePlugin);
        expect((contentVueCfg.plugins![1] as {name: string; api: {options: {template?: {compilerOptions?: {hoistStatic?: boolean}}}}}).name).toBe('vite:vue');
        expect((contentVueCfg.plugins![1] as {api: {options: {template?: {compilerOptions?: {hoistStatic?: boolean}}}}}).api.options.template?.compilerOptions?.hoistStatic).toBe(false);

        const popupVueCfg: {plugins?: unknown[]} = {plugins: [originalVuePlugin]};
        viteHelpers.configureContentScriptVuePlugin([{type: 'popup', name: 'popup'}], popupVueCfg);
        expect(popupVueCfg.plugins![0]).toBe(originalVuePlugin);

        const prunedBridgeCfg: {plugins?: unknown[]} = {plugins: [{name: 'keep'}]};
        viteHelpers.configureContentScriptVuePlugin([{type: 'content-script', name: 'youtubeBridge'}], prunedBridgeCfg);
        expect(prunedBridgeCfg.plugins).toEqual([{name: 'keep'}]);

        const uiChunkConfig: {build?: {chunkSizeWarningLimit?: number; rolldownOptions?: {output?: {codeSplitting?: {groups: {name: string; test: RegExp}[]}}}}} = {};
        viteHelpers.configureExtensionUiChunks([{type: 'popup'}, {type: 'options'}], uiChunkConfig);
        expect(uiChunkConfig.build!.chunkSizeWarningLimit).toBe(1250);
        const explicitLimitUiConfig: {build?: {chunkSizeWarningLimit?: number}} = {build: {chunkSizeWarningLimit: 900}};
        viteHelpers.configureExtensionUiChunks([{type: 'popup'}, {type: 'options'}], explicitLimitUiConfig);
        expect(explicitLimitUiConfig.build!.chunkSizeWarningLimit).toBe(900);
        const groups = uiChunkConfig.build!.rolldownOptions!.output!.codeSplitting!.groups;
        expect(groups.map(group => group.name)).toEqual([
            'vite-preload',
            'vendor-dexie',
            'vendor-saxes',
            'vendor-jszip',
            'vendor-pako',
            'vendor-noble',
            'vendor-element-plus',
            'vue-runtime',
            'domain-parser',
            'popup-zh-cn-catalog',
            'zh-cn-catalog',
            'pdf-export',
            'pdf-reader',
            'vendor-ai',
            'vendor-utils',
        ]);
        const choose = (id: string) => groups.find(group => group.test.test(id))?.name;
        expect(choose('\0vite/preload-helper.js')).toBe('vite-preload');
        expect(choose('/app/node_modules/dexie/dist/dexie.mjs')).toBe('vendor-dexie');
        expect(choose('/app/node_modules/@noble/ciphers/aes.js')).toBe('vendor-noble');
        expect(choose('/app/node_modules/element-plus/es/components/select/index.mjs')).toBe('vendor-element-plus');
        expect(choose('/app/node_modules/@element-plus/icons-vue/dist/index.js')).toBe('vendor-element-plus');
        expect(choose('/app/node_modules/jszip/lib/index.js')).toBe('vendor-jszip');
        expect(choose('/app/node_modules/pako/dist/pako.esm.mjs')).toBe('vendor-pako');
        expect(choose('/app/src/core/i18n/messages/zh-CN.ts')).toBe('zh-cn-catalog');
        expect(choose(String.raw`C:\app\src\core\i18n\messages\settings-copy\zh-CN.json`)).toBe('zh-cn-catalog');
        expect(choose('/app/src/core/i18n/messages/pdfWorkspace.ts')).toBeUndefined();
        for (const excluded of [
            '/app/src/core/i18n/messages/siteRulesWorkspace.ts',
            '/app/src/core/i18n/messages/glossaryWorkspace.ts',
            '/app/src/core/i18n/messages/fluentreadCloud.ts',
            '/app/src/core/i18n/messages/learningCenter.ts',
            '/app/src/core/i18n/messages/settingsUxPolish.ts',
            '/app/src/core/i18n/messages/thunderbirdPopup.ts',
            '/app/src/core/i18n/messages/onboarding.ts',
            '/app/src/core/i18n/messages/pdf-workspace/en-US.json',
            '/app/src/core/i18n/messages/site-rules-workspace/ja-JP.json',
            '/app/src/core/i18n/messages/glossary-workspace/ko-KR.json',
            '/app/src/core/i18n/messages/fluentread-cloud/en-US.json',
            '/app/src/core/i18n/messages/learning-center/ru-RU.json',
            '/app/src/core/i18n/messages/settings-ux-polish/fr-FR.json',
            '/app/src/core/i18n/messages/image-ocr/es-ES.json',
            '/app/src/core/i18n/messages/thunderbird-popup/en-US.json',
        ]) {
            expect(choose(excluded), excluded).toBeUndefined();
        }
        expect(choose('/app/src/core/i18n/index.ts')).toBeUndefined();
        expect(choose('/app/node_modules/@pdf-lib/fontkit/dist/fontkit.es.js')).toBe('pdf-export');
        expect(choose('\0fluentread-kokoro-stub:empty')).toBe('vendor-ai');
        expect(choose('\0fluentread-transformers-v3-slim:entry')).toBe('vendor-ai');
        expect(choose('\0fluentread-transformers-v4-slim:entry')).toBe('vendor-ai');
        expect(choose('\0fluentread-transformers-v4-slim:models')).toBe('vendor-ai');
        expect(choose('/app/node_modules/@ctrl/tinycolor/dist/module/index.js')).toBe('vendor-utils');
        expect(choose('/app/src/features/settings/ui/InterfaceSettings.vue')).toBeUndefined();
        expect(choose('/app/src/features/image-translation/runtime/content/client.ts')).toBeUndefined();
        expect(choose('/app/src/app/offscreen/imageTranslation.ts')).toBeUndefined();
        expect(choose('/app/src/features/local-tts/offscreen/tts.worker.ts')).toBeUndefined();

        const modernPdf = viteHelpers.pdfjsModernBuildPlugin('/repo');
        const modernPdfFacadeId = modernPdf.resolveId('pdfjs-dist/legacy/build/pdf.mjs');
        expect(modernPdfFacadeId).toBe('\0fluentread-pdfjs-modern-facade');
        expect(modernPdf.load(modernPdfFacadeId!)).toContain('GlobalWorkerOptions, OPS, PDFDataRangeTransport, TextLayer, getDocument');
        expect(modernPdf.load(modernPdfFacadeId!)).toContain('/repo/node_modules/pdfjs-dist/build/pdf.mjs');
        const strippedPdf = modernPdf.transform.handler(
            'const X = 1;\n{\n  globalThis._pdfjsTestingUtils = {HighlightOutliner};\n}\nglobalThis.pdfjsLib = {X};\nexport {X};',
            '/repo/node_modules/pdfjs-dist/build/pdf.mjs',
        );
        expect(strippedPdf?.code).not.toContain('pdfjsLib');
        expect(strippedPdf?.code).toContain('export {X};');
        expect(modernPdf.resolveId('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url')).toBe('/repo/node_modules/pdfjs-dist/build/pdf.worker.min.mjs?url');
        expect(modernPdf.resolveId('pdfjs-dist/build/pdf.mjs')).toBeNull();

        const stdFontSlim = viteHelpers.pdfLibStandardFontsSlimBuildPlugin();
        const stdFontId = stdFontSlim.resolveId('./Font', '/repo/node_modules/@pdf-lib/standard-fonts/es/index.js');
        expect(stdFontId).toBe('\0fluentread-pdflib-standard-fonts-slim');
        expect(stdFontSlim.resolveId('./Encoding', '/repo/node_modules/@pdf-lib/standard-fonts/es/index.js')).toBeNull();
        expect(stdFontSlim.load(stdFontId!)).toContain('FontNames["Helvetica"] = "Helvetica"');

        const sharedBridge = viteHelpers.extensionSharedContentBridgePlugin('/repo');
        expect(viteHelpers.SHARED_CONTENT_BRIDGE_TARGETS).toHaveLength(15);
        expect(sharedBridge.resolveId('vue')).toEqual({id: '/content-scripts/chunks/shared-vue.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('defuddle')).toEqual({id: '/content-scripts/chunks/shared-defuddle.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('franc-min')).toEqual({id: '/content-scripts/chunks/shared-lang-detect.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('@/src/core/config/validation')).toEqual({id: '/content-scripts/chunks/shared-core.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('entities')).toEqual({id: '/content-scripts/chunks/shared-entities.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('entities/lib/decode.js')).toEqual({id: '/content-scripts/chunks/shared-entities.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('entities/lib/esm/decode.js')).toEqual({id: '/content-scripts/chunks/shared-entities.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('entities/lib/escape.js')).toEqual({id: '/content-scripts/chunks/shared-entities.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('entities/lib/esm/escape.js')).toEqual({id: '/content-scripts/chunks/shared-entities.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('@/src/ui/assets/serviceBrandIcons')).toEqual({id: '/content-scripts/chunks/shared-service-brand-icons.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('@/src/services/translation/context/markdown')).toEqual({id: '/content-scripts/chunks/shared-markdown.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('@/src/shared/text/htmlEntities')).toEqual({id: '/content-scripts/chunks/shared-entities.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('/repo/src/shared/text/htmlEntities.ts')).toEqual({id: '/content-scripts/chunks/shared-entities.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('@/src/core/site-adaptation/catalog')).toEqual({id: '/content-scripts/chunks/shared-site-adaptation.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('/repo/src/core/site-adaptation/catalog')).toEqual({id: '/content-scripts/chunks/shared-site-adaptation.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('@/src/core/translation/engine')).toEqual({id: '/content-scripts/chunks/shared-translation-dom.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('@/src/features/video-subtitle/transcription')).toEqual({id: '/content-scripts/chunks/shared-feature-domains.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('@/src/core/language/technicalTokens')).toEqual({id: '/content-scripts/chunks/shared-lang-detect.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('@/src/features/document-translation/core/materialLocator')).toEqual({id: '/content-scripts/chunks/shared-lang-detect.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('@/src/features/information-highlight/domain/keywords')).toEqual({id: '/content-scripts/chunks/shared-highlight.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('@/src/features/selection-translation/ui/SelectionTranslator.vue')).toBeNull();
        expect(sharedBridge.resolveId('@/src/ui/i18n/legacyDom')).toEqual({id: '/content-scripts/chunks/shared-vue.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('@/src/services/config/application')).toEqual({id: '/content-scripts/chunks/shared-config-runtime.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('@/src/services/translation/capabilities')).toEqual({id: '/content-scripts/chunks/shared-config-runtime.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('@/src/services/translation/requestScheduler')).toEqual({id: '/content-scripts/chunks/shared-services-core.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('@/src/features/full-page-translation/toolbarStatus')).toEqual({id: '/content-scripts/chunks/shared-ui-primitives.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('@/src/core/config/popupViewModel')).toEqual({id: '/content-scripts/chunks/shared-ui-primitives.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('@/src/core/i18n/language')).toEqual({id: '/content-scripts/chunks/shared-ui-primitives.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('@/src/platform/browser/capabilities')).toEqual({id: '/content-scripts/chunks/shared-ui-primitives.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('@/src/services/translation/errors')).toEqual({id: '/content-scripts/chunks/shared-ui-primitives.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('@/src/ui/translationLoadingIndicator')).toEqual({id: '/content-scripts/chunks/shared-translation-dom.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('@/src/core/config/mangaSiteCatalog')).toEqual({id: '/content-scripts/chunks/shared-feature-domains.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('@/src/core/i18n/remoteLanguagePacks')).toEqual({id: '/content-scripts/chunks/shared-core.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('@/src/core/config/model')).toEqual({id: '/content-scripts/chunks/shared-core.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('@/src/core/config/sensitiveKeys')).toEqual({id: '/content-scripts/chunks/shared-core.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('@/src/core/personal-corrections/store')).toEqual({id: '/content-scripts/chunks/shared-text-processing.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('@/src/core/personal-corrections/public')).toEqual({id: '/content-scripts/chunks/shared-text-processing.esm.js', external: 'absolute'});
        expect(viteHelpers.SHARED_CONTENT_BRIDGE_TARGETS.find((t) => t.entryName === 'shared-text-processing')?.localFiles).toContain('src/core/personal-corrections/store.ts');
        expect(sharedBridge.resolveId('@/src/core/glossary/match')).toEqual({id: '/content-scripts/chunks/shared-text-processing.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('@/src/core/privacy/detect')).toEqual({id: '/content-scripts/chunks/shared-text-processing.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('@/src/core/xml/safeXml')).toEqual({id: '/content-scripts/chunks/shared-text-processing.esm.js', external: 'absolute'});
        expect(sharedBridge.resolveId('@ctrl/tinycolor')).toEqual({id: '/content-scripts/chunks/shared-core.esm.js', external: 'absolute'});
        // 含 WXT browser / webextension-polyfill 依赖的模块严禁进入纯 Worker 可共享的 shared-core 桥接。
        expect(sharedBridge.resolveId('@/src/platform/storage/downloadProgress')).toBeNull();
        expect(sharedBridge.resolveId('@/src/services/site-adaptation/officialClient')).toBeNull();
        expect(sharedBridge.resolveId('@/src/features/image-translation/runtime/content/client')).toBeNull();
        expect(sharedBridge.resolveId('other-pkg')).toBeNull();

        const pakoDedup = viteHelpers.pdfLibPakoDedupBuildPlugin('/repo');
        expect(pakoDedup.resolveId('pako', '/repo/node_modules/pdf-lib/es/core/PDFContext.js')).toBe('/repo/node_modules/pako/dist/pako.esm.mjs');
        expect(pakoDedup.resolveId('pako', '/repo/node_modules/@pdf-lib/fontkit/dist/fontkit.es.js')).toBe('/repo/node_modules/pako/dist/pako.esm.mjs');
        expect(pakoDedup.resolveId('pako', '/repo/node_modules/@pdf-lib/upng/UPNG.js')).toBe('/repo/node_modules/pako/dist/pako.esm.mjs');
        expect(pakoDedup.resolveId('pako', '/repo/src/other.ts')).toBe('/repo/node_modules/pako/dist/pako.esm.mjs');
        expect(pakoDedup.resolveId('pako', '/repo/node_modules/pako/dist/pako.esm.mjs')).toBeNull();
        expect(pakoDedup.resolveId('jszip', '/repo/src/other.ts')).toBe('/repo/node_modules/jszip/lib/index.js');
        expect(pakoDedup.load(pakoDedup.resolveId('lie', '/repo/node_modules/jszip/lib/external.js')!)).toBe('export default Promise;\n');
        expect(pakoDedup.load(pakoDedup.resolveId('readable-stream', '/repo/node_modules/jszip/lib/support.js')!)).toBe('export default {};\n');
        const patchedJszipUtils = pakoDedup.transform.handler(
            'require("setimmediate");\nexports.delay = function(cb) { setImmediate(function () { cb(); }); };',
            '/repo/node_modules/jszip/lib/utils.js',
        );
        expect(patchedJszipUtils?.code).not.toContain('setImmediate');
        expect(patchedJszipUtils?.code).toContain('Promise.resolve().then(function () {');
        const patchedJszipNode = pakoDedup.transform.handler(
            'module.exports = { isNode : typeof Buffer !== "undefined" };',
            '/repo/node_modules/jszip/lib/nodejsUtils.js',
        );
        expect(patchedJszipNode?.code).toContain('isNode : false');
        const strippedUpng = pakoDedup.transform.handler(
            "import pako from 'pako';\nUPNG.decode = function(){};\nUPNG.encode = function(bufs, w, h, ps, dels, tabs, forbidPlte) { return pako.deflate(bufs); };\nexport default UPNG;",
            '/repo/node_modules/@pdf-lib/upng/UPNG.js',
        );
        expect(strippedUpng?.code).not.toContain("import pako from 'pako'");
        expect(strippedUpng?.code).not.toContain('UPNG.encode');
        expect(strippedUpng?.code).toContain('UPNG.decode');
        expect(strippedUpng?.code).toContain('export default UPNG;');

        const tldtsPlugin = viteHelpers.tldtsLabelTextNoInlineBuildPlugin();
        expect(tldtsPlugin.name).toBe('fluentread-tldts-no-inline');
        const tldtsId = '/app/node_modules/tldts/dist/es6/src/data/trie.js';
        const transformedTrie = tldtsPlugin.transform.handler('export const labelText = "orgcom";\n', tldtsId);
        expect(transformedTrie?.code).toContain('export let labelText = "orgcom";');
        expect(tldtsPlugin.transform.handler('export const other = "x";', tldtsId)).toBeNull();
        expect(tldtsPlugin.transform.handler('export const labelText = "orgcom";', '/app/src/other.ts')).toBeNull();

        const cloudStubPlugin = viteHelpers.disabledFluentReadCloudRuntimeStubBuildPlugin();
        expect(cloudStubPlugin.name).toBe('fluentread-disabled-fluentread-cloud-runtime-stub');
        const resolvedCloud = cloudStubPlugin.resolveId('@/src/app/background/fluentReadCloudRuntime', '/app/src/app/background/configMessageHandlers.ts');
        expect(resolvedCloud).toBe('\0fluentread-disabled-fluentread-cloud-runtime-stub');
        expect(cloudStubPlugin.resolveId('./fluentReadCloudRuntime', '/app/src/app/background/configMessageHandlers.ts')).toBe('\0fluentread-disabled-fluentread-cloud-runtime-stub');
        expect(cloudStubPlugin.resolveId('./fluentReadCloudRuntime.ts?v=1', '/app/src/app/background/configMessageHandlers.ts')).toBe('\0fluentread-disabled-fluentread-cloud-runtime-stub');
        expect(cloudStubPlugin.resolveId('./otherRuntime', '/app/src/app/background/configMessageHandlers.ts')).toBeNull();
        expect(cloudStubPlugin.resolveId('./fluentReadCloudRuntime', '\0virtual')).toBeNull();
        expect(cloudStubPlugin.resolveId('@/src/app/background/googleDriveSyncRuntime')).toBeNull();
        const stubCode = cloudStubPlugin.load(resolvedCloud!);
        expect(stubCode).toContain('export function createFluentReadCloudRuntime()');
        expect(stubCode).toContain('UNAVAILABLE');
        const resolvedCloudUi = cloudStubPlugin.resolveId('./FluentReadCloudSync.vue', '/app/src/features/settings/ui/CloudConfigBackup.vue');
        expect(resolvedCloudUi).toBe('\0fluentread-disabled-fluentread-cloud-ui-stub');
        expect(cloudStubPlugin.resolveId('@/src/features/settings/ui/FluentReadCloudSync.vue')).toBe('\0fluentread-disabled-fluentread-cloud-ui-stub');
        expect(cloudStubPlugin.load(resolvedCloudUi!)).toContain('return null;');
        const resolvedCloudMessages = cloudStubPlugin.resolveId('@/src/core/i18n/messages/fluentreadCloud', '/app/src/features/settings/ui/CloudConfigBackup.vue');
        expect(resolvedCloudMessages).toBe('\0fluentread-disabled-fluentread-cloud-messages-stub');
        expect(cloudStubPlugin.load(resolvedCloudMessages!)).toContain('export function formatFluentReadCloudMessage');
        expect(cloudStubPlugin.load('\0other')).toBeNull();

        const bgProducer = viteHelpers.extensionBackgroundBridgeProducerPlugin();
        expect(viteHelpers.EXTENSION_BACKGROUND_BRIDGE_TARGETS).toHaveLength(3);
        for (const target of viteHelpers.EXTENSION_BACKGROUND_BRIDGE_TARGETS) {
            expect(bgProducer.resolveId(target.virtualId)).toBe(target.virtualId);
            expect(bgProducer.load(target.virtualId)).toBe(target.exportCode);
        }
        expect(bgProducer.resolveId('other-id')).toBeNull();
        expect(bgProducer.load('other-id')).toBeNull();

        const bgConsumer = viteHelpers.extensionBackgroundBridgeConsumerPlugin();
        expect(bgConsumer.resolveId('tldts')).toEqual({id: '/chunks/shared-bg-domain-parser.esm.js', external: 'absolute'});
        expect(bgConsumer.resolveId('dexie')).toEqual({id: '/chunks/shared-bg-dexie.esm.js', external: 'absolute'});
        expect(bgConsumer.resolveId('saxes')).toEqual({id: '/chunks/shared-bg-saxes.esm.js', external: 'absolute'});
        expect(bgConsumer.resolveId('other-pkg')).toBeNull();

        const bgOnlyCfg: {plugins?: unknown[]} = {plugins: []};
        viteHelpers.extendExtensionBackgroundBridgeConfig([{type: 'background', name: 'background', options: {type: 'module'}}], bgOnlyCfg);
        expect((bgOnlyCfg.plugins![0] as {name: string}).name).toBe('fluentread-extension-bg-bridge-consumer');
        const classicBgCfg: {plugins?: unknown[]} = {plugins: []};
        viteHelpers.extendExtensionBackgroundBridgeConfig([{type: 'background', name: 'background'}], classicBgCfg);
        expect(classicBgCfg.plugins).toEqual([]);

        const uiWithBgBridge: {
            plugins?: unknown[];
            build?: {
                rollupOptions?: {input?: Record<string, string>; output?: {entryFileNames?: (info: {name: string}) => string}};
                rolldownOptions?: {output?: {codeSplitting?: {groups: {name: string; test: RegExp}[]}}};
            };
        } = {
            build: {
                rollupOptions: {
                    input: {popup: '/repo/entrypoints/popup/index.html'},
                    output: {entryFileNames: ({name}) => (name === 'popup' ? 'chunks/popup-hash.js' : `${name}.js`)},
                },
            },
        };
        viteHelpers.configureExtensionUiChunks([{type: 'popup', name: 'popup'}], uiWithBgBridge as never, {enableModuleBackgroundBridge: true});
        expect(uiWithBgBridge.build?.rollupOptions?.input?.['shared-bg-dexie']).toBe('\0fluentread-bg-bridge:dexie');
        expect(uiWithBgBridge.build?.rollupOptions?.output?.entryFileNames?.({name: 'shared-bg-dexie'})).toBe('chunks/shared-bg-dexie.esm.js');
        expect(uiWithBgBridge.build?.rollupOptions?.output?.entryFileNames?.({name: 'popup'})).toBe('chunks/popup-hash.js');
        expect(uiWithBgBridge.build?.rollupOptions?.output?.entryFileNames?.({name: 'localTtsWorker'})).toBe('localTtsWorker.js');
    });

    it('共享内容脚本 ESM 构建组正确分组、改写 ENTRYPOINT/Shadow CSS 并重建各入口 CSS 与轻量 classic 加载器', async () => {
        const makeEntry = (name: string, type = 'content-script', cssInjectionMode?: string) => ({
            name,
            type,
            inputPath: `/repo/entrypoints/${name}.ts`,
            outputDir: '/repo/.output/chrome-mv3',
            options: cssInjectionMode ? {cssInjectionMode} : {},
        });
        const content = makeEntry('content', 'content-script', 'ui');
        const netease = makeEntry('neteaseMailFrame', 'content-script', 'ui');
        const supported = makeEntry('supportedFrame', 'content-script', 'ui');
        const video = makeEntry('videoSubtitleFrame', 'content-script', 'manual');
        const bridge = makeEntry('youtubeBridge', 'content-script');
        const background = makeEntry('background', 'background');
        const groups = [background, content, bridge, netease, supported, video] as unknown as Parameters<typeof viteHelpers.groupContentScriptRuntimes>[0];

        viteHelpers.groupContentScriptRuntimes(groups);
        expect(groups).toEqual([background, [content, netease, supported, video], bridge]);
        // 幂等：重复调用不会拆散或重排已分组内容脚本。
        const snapshot = [...groups];
        viteHelpers.groupContentScriptRuntimes(groups);
        expect(groups).toEqual(snapshot);

        // 少于 2 个共享内容脚本时保持原样。
        const single = [content, bridge] as unknown as Parameters<typeof viteHelpers.groupContentScriptRuntimes>[0];
        viteHelpers.groupContentScriptRuntimes(single);
        expect(single).toEqual([content, bridge]);

        const entries = [content, netease, supported, video];
        expect(viteHelpers.isSharedContentScriptGroup(entries)).toBe(true);
        expect(viteHelpers.isSharedContentScriptGroup([content])).toBe(false);
        expect(viteHelpers.isSharedContentScriptGroup([content, bridge])).toBe(false);

        const viteCfg: {mode?: string; build?: Record<string, unknown>; plugins?: unknown[]} = {
            mode: 'production',
            build: {rollupOptions: {output: {}}},
            plugins: [],
        };
        viteHelpers.configureSharedContentScriptBuild([content], viteCfg as never);
        expect(viteCfg.plugins).toEqual([]);

        viteHelpers.configureSharedContentScriptBuild(entries, viteCfg as never);
        expect(viteCfg.build!.modulePreload).toBe(false);
        expect((viteCfg.build!.rolldownOptions as {preserveEntrySignatures?: unknown}).preserveEntrySignatures)
            .toBe('allow-extension');
        expect((viteCfg.build!.rollupOptions as {preserveEntrySignatures?: unknown}).preserveEntrySignatures)
            .toBe('allow-extension');
        expect((viteCfg.build!.rolldownOptions as {output: Record<string, unknown>}).output.entryFileNames)
            .toBe('content-scripts/chunks/[name].esm.js');
        expect((viteCfg.build!.rolldownOptions as {output: Record<string, unknown>}).output.chunkFileNames)
            .toBe('content-scripts/chunks/[name]-[hash].js');
        const csGroups = ((viteCfg.build!.rolldownOptions as {output: {codeSplitting: {groups: {name: string; includeDependenciesRecursively?: boolean; test: RegExp}[]}}}).output.codeSplitting.groups);
        for (const domainName of ['cs-site-adaptation', 'cs-translation-dom', 'cs-lang-detect', 'cs-highlight', 'cs-feature-domains', 'cs-services-core', 'cs-config-runtime', 'cs-text-processing', 'cs-ui-primitives', 'cs-shared-core']) {
            expect(csGroups.find(group => group.name === domainName)?.includeDependenciesRecursively).toBe(false);
        }
        const chooseCs = (id: string) => csGroups.find(group => group.test.test(id))?.name;
        expect(chooseCs('/repo/src/shared/text/htmlEntities.ts')).toBe('cs-html-entities');
        expect(chooseCs('/repo/node_modules/entities/dist/esm/index.js')).toBe('cs-html-entities');
        expect(chooseCs('/repo/node_modules/defuddle/dist/index.js')).toBe('cs-defuddle');
        expect(chooseCs('/repo/node_modules/turndown/lib/turndown.es.js')).toBe('cs-markdown');
        expect(chooseCs('/repo/node_modules/mathml-to-latex/dist/index.js')).toBe('cs-mathml');
        expect(chooseCs('/repo/src/core/site-adaptation/catalog/websites.json')).toBe('cs-site-adaptation');
        expect(chooseCs('/repo/src/core/translation/engine.ts')).toBe('cs-translation-dom');
        // formSafety 依赖 dom.ts，必须与其同块，否则 cs-shared-core ↔ cs-translation-dom 形成块级循环，动态加载运行时会读到未初始化导出。
        expect(chooseCs('/repo/src/core/translation/formSafety.ts')).toBe('cs-translation-dom');
        expect(chooseCs('/repo/node_modules/franc-min/data.js')).toBe('cs-lang-detect');
        expect(chooseCs('/repo/src/core/language/pagePrimaryLanguage.ts')).toBe('cs-lang-detect');
        expect(chooseCs('/repo/src/features/information-highlight/domain/frequencyData.ts')).toBe('cs-highlight');
        expect(chooseCs('/repo/src/core/config/validation.ts')).toBe('cs-shared-core');
        expect(chooseCs('/repo/src/core/xml/safeXml.ts')).toBe('cs-text-processing');
        expect(chooseCs('/repo/src/core/glossary/match.ts')).toBe('cs-text-processing');
        expect(chooseCs('/repo/src/core/privacy/detect.ts')).toBe('cs-text-processing');
        expect(viteCfg.plugins).toHaveLength(1);

        const plugin = viteHelpers.sharedContentScriptBuildPlugin(entries, true);
        expect(plugin.resolveId.handler('\0vite/preload-helper.js')).toBe('\0vite/preload-helper.js');
        expect(plugin.resolveId.handler('vite/preload-helper.js')).toBe('\0vite/preload-helper.js');
        expect(plugin.resolveId.handler('./other.js')).toBeNull();
        expect(plugin.load.handler('\0vite/preload-helper.js')).toBe('export const __vitePreload = (baseModule) => baseModule();\n');
        expect(plugin.load.handler('vite/preload-helper.js')).toBe('export const __vitePreload = (baseModule) => baseModule();\n');
        expect(plugin.load.handler('./other.js')).toBeNull();
        const virtualEntrySource = readFileSync(
            join(process.cwd(), 'node_modules/wxt/dist/virtual/content-script-isolated-world-entrypoint.mjs'),
            'utf8',
        );
        const virtualTransformed = plugin.transform.handler(
            virtualEntrySource,
            '\0virtual:wxt-content-script-isolated-world-entrypoint?/repo/entrypoints/neteaseMailFrame.ts',
        );
        expect(virtualTransformed?.code).toContain('export async function __fluentReadBoot()');
        expect(virtualTransformed?.code).toContain('new ContentScriptContext("neteaseMailFrame", options)');
        expect(virtualTransformed?.code).toContain('if (!__frPluginsInitialized)');
        expect(virtualTransformed?.code).toContain('export default __fluentReadBoot;');
        expect(virtualTransformed?.code).not.toContain('import.meta.env.ENTRYPOINT');
        expect(() => plugin.transform.handler(
            'changed upstream virtual entry',
            '\0virtual:wxt-content-script-isolated-world-entrypoint?/repo/entrypoints/neteaseMailFrame.ts',
        )).toThrow(/content-script-isolated-world-entrypoint\.mjs/u);
        expect(plugin.transform.handler('plain', '/repo/src/app/content/runtime.ts')).toBeNull();

        const customEventsSource = readFileSync(
            join(process.cwd(), 'node_modules/wxt/dist/utils/internal/custom-events.mjs'),
            'utf8',
        );
        const transformedCustomEvents = plugin.transform.handler(
            customEventsSource,
            '/repo/node_modules/wxt/dist/utils/internal/custom-events.mjs',
        );
        expect(transformedCustomEvents?.code).not.toContain('import.meta.env.ENTRYPOINT');
        expect(transformedCustomEvents?.code).not.toContain('wxt/browser');
        expect(transformedCustomEvents?.code).not.toContain('const browser =');
        expect(transformedCustomEvents?.code).toContain('(typeof browser !== "undefined" ? browser : globalThis.chrome)?.runtime?.id');
        expect(transformedCustomEvents?.code).toContain('function getUniqueEventName(eventName, contentScriptName = "content")');
        expect(transformedCustomEvents?.code).toContain('constructor(newUrl, oldUrl, contentScriptName)');
        expect(() => plugin.transform.handler(
            'changed upstream',
            '/repo/node_modules/wxt/dist/utils/internal/custom-events.mjs',
        )).toThrow(/custom-events\.mjs/u);

        const contextSource = readFileSync(
            join(process.cwd(), 'node_modules/wxt/dist/utils/content-script-context.mjs'),
            'utf8',
        );
        const transformedContext = plugin.transform.handler(
            contextSource,
            '/repo/node_modules/wxt/dist/utils/content-script-context.mjs',
        );
        expect(transformedContext?.code).not.toContain('wxt/browser');
        expect(transformedContext?.code).not.toContain('const browser =');
        expect(transformedContext?.code).toContain('(typeof browser !== "undefined" ? browser : globalThis.chrome)?.runtime?.id');
        expect(transformedContext?.code).toContain('getUniqueEventName(type, this.contentScriptName)');
        expect(transformedContext?.code).toContain('getUniqueEventName("wxt:content-script-started", this.contentScriptName)');
        expect(() => plugin.transform.handler(
            'changed upstream',
            '/repo/node_modules/wxt/dist/utils/content-script-context.mjs',
        )).toThrow(/content-script-context\.mjs/u);

        const locationWatcherSource = readFileSync(
            join(process.cwd(), 'node_modules/wxt/dist/utils/internal/location-watcher.mjs'),
            'utf8',
        );
        const transformedWatcher = plugin.transform.handler(
            locationWatcherSource,
            '/repo/node_modules/wxt/dist/utils/internal/location-watcher.mjs',
        );
        expect(transformedWatcher?.code).toContain('new WxtLocationChangeEvent(newUrl, lastUrl, ctx.contentScriptName)');
        expect(() => plugin.transform.handler(
            'changed upstream',
            '/repo/node_modules/wxt/dist/utils/internal/location-watcher.mjs',
        )).toThrow(/location-watcher\.mjs/u);

        const shadowRootSource = [
            'async function createShadowRootUi(ctx, options) {',
            '\tif (!options.inheritStyles) css.push(`/* WXT Shadow Root Reset */ :host{all:initial !important;}`);',
            '\tif (ctx.options?.cssInjectionMode === "ui") {',
            '\t\tconst entryCss = await loadCss();',
            '\t}',
            '}',
            'async function loadCss() {',
            '\tconst url = browser.runtime.getURL(`/content-scripts/${import.meta.env.ENTRYPOINT}.css`);',
            '}',
        ].join('\n');
        const transformedShadow = plugin.transform.handler(
            shadowRootSource,
            '/repo/node_modules/wxt/dist/utils/content-script-ui/shadow-root.mjs',
        );
        expect(transformedShadow?.code).toContain('globalThis.__FLUENTREAD_CONTENT_UI_CSS__?.[ctx?.contentScriptName]');
        expect(transformedShadow?.code).toContain('loadCss(ctx?.contentScriptName)');
        expect(() => plugin.transform.handler(
            'changed upstream',
            '/repo/node_modules/wxt/dist/utils/content-script-ui/shadow-root.mjs',
        )).toThrow(/shadow-root\.mjs/u);

        const emitted: Array<{type: 'asset'; fileName: string; source: string}> = [];
        const bundle: Record<string, any> = {
            'content-scripts/chunks/content.esm.js': {
                type: 'chunk',
                fileName: 'content-scripts/chunks/content.esm.js',
                code: 'const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=["assets/cs-writing.css","assets/cs-content.css"])))=>i.map(i=>d[i]);const load=()=>import(`./runtime-AbCd1234.js`).then(e=>e.t);',
                imports: ['content-scripts/chunks/shared.js'],
                dynamicImports: ['content-scripts/chunks/writing.js'],
                viteMetadata: {importedCss: new Set(['assets/cs-content.css'])},
            },
            'content-scripts/chunks/neteaseMailFrame.esm.js': {
                type: 'chunk',
                fileName: 'content-scripts/chunks/neteaseMailFrame.esm.js',
                imports: ['content-scripts/chunks/shared.js'],
                dynamicImports: [],
                viteMetadata: {importedCss: new Set()},
            },
            'content-scripts/chunks/supportedFrame.esm.js': {
                type: 'chunk',
                fileName: 'content-scripts/chunks/supportedFrame.esm.js',
                imports: [],
                dynamicImports: ['content-scripts/chunks/edx.js'],
                viteMetadata: {importedCss: new Set()},
            },
            'content-scripts/chunks/videoSubtitleFrame.esm.js': {
                type: 'chunk',
                fileName: 'content-scripts/chunks/videoSubtitleFrame.esm.js',
                imports: ['content-scripts/chunks/edx.js'],
                dynamicImports: [],
                viteMetadata: {importedCss: new Set()},
            },
            'content-scripts/chunks/shared.js': {
                type: 'chunk',
                fileName: 'content-scripts/chunks/shared.js',
                imports: [],
                dynamicImports: [],
                viteMetadata: {importedCss: new Set(['assets/cs-shared.css'])},
            },
            'content-scripts/chunks/writing.js': {
                type: 'chunk',
                fileName: 'content-scripts/chunks/writing.js',
                code: 'export const writing = 1;',
                imports: [],
                dynamicImports: [],
                viteMetadata: {importedCss: new Set(['assets/cs-writing.css'])},
            },
            'content-scripts/chunks/edx.js': {
                type: 'chunk',
                fileName: 'content-scripts/chunks/edx.js',
                imports: [],
                dynamicImports: [],
                viteMetadata: {importedCss: new Set(['assets/cs-edx.css'])},
            },
            'assets/cs-shared.css': {type: 'asset', fileName: 'assets/cs-shared.css', source: '.shared{color:red}'},
            'assets/cs-writing.css': {type: 'asset', fileName: 'assets/cs-writing.css', source: '.writing{color:blue}'},
            'assets/cs-content.css': {type: 'asset', fileName: 'assets/cs-content.css', source: '.content{color:green}'},
            'assets/cs-edx.css': {type: 'asset', fileName: 'assets/cs-edx.css', source: '.edx{color:orange}'},
        };
        plugin.generateBundle.handler.call({emitFile: (file) => emitted.push(file)}, {}, bundle);

        const emittedByName = Object.fromEntries(emitted.map((item) => [item.fileName, item.source]));
        expect(emittedByName['content-scripts/content.css']).toBe('.shared{color:red}\n.content{color:green}');
        expect(bundle['content-scripts/chunks/writing.js'].code).toContain('.set("writing.css",".writing{color:blue}")');
        expect(bundle['content-scripts/chunks/writing.js'].code).not.toContain('assets/cs-');
        expect(emittedByName['content-scripts/neteaseMailFrame.css']).toBe('.shared{color:red}');
        expect(emittedByName['content-scripts/supportedFrame.css']).toBe('.edx{color:orange}');
        expect(emittedByName['content-scripts/videoSubtitleFrame.css']).toBeUndefined();
        expect(emittedByName['content-scripts/content.js']).toContain('/content-scripts/content.css');
        expect(emittedByName['content-scripts/content.js']).toContain('application/xhtml+xml');
        expect(emittedByName['content-scripts/content.js']).toContain('http://www.w3.org/1999/xhtml');
        expect(emittedByName['content-scripts/content.js']).toContain('WXT Shadow Root Reset');
        expect(emittedByName['content-scripts/content.js']).toContain('content-scripts/chunks/content.esm.js');
        expect(emittedByName['content-scripts/content.js']).toContain('__fluentReadBoot');
        expect(emittedByName['content-scripts/content.js']).toContain('res.ok');
        expect(emittedByName['content-scripts/content.js']).toContain('origin==="null"');
        expect(emittedByName['content-scripts/content.js']).toContain('imap|mailbox|imap-message|mailbox-message|news|snews|nntp|file');
        expect(emittedByName['content-scripts/content.js']).toContain('location?.protocol');
        expect(emittedByName['content-scripts/content.js']).toContain('pagehide');
        expect(emittedByName['content-scripts/content.js']).toContain('fr_retry=');
        expect((bundle['content-scripts/chunks/content.esm.js'] as {code?: string}).code).toContain(
            'globalThis.__FLUENTREAD_IMPORT_CONTENT_RUNTIME__=(q)=>import("./runtime-AbCd1234.js"+q).then(e=>e.t);',
        );
        expect(emittedByName['content-scripts/neteaseMailFrame.js']).toContain('/content-scripts/neteaseMailFrame.css');
        expect(emittedByName['content-scripts/neteaseMailFrame.js']).not.toContain('@fluentread-shared-css');
        expect(emittedByName['content-scripts/supportedFrame.js']).not.toContain('__FLUENTREAD_SUPPORTED_FRAME_CSS_URL__');
        expect(emittedByName['content-scripts/supportedFrame.js']).not.toContain('WXT Shadow Root Reset');
        expect(emittedByName['content-scripts/supportedFrame.js']).toContain('content-scripts/chunks/supportedFrame.esm.js');
        expect(emittedByName['content-scripts/videoSubtitleFrame.js']).toContain('content-scripts/chunks/videoSubtitleFrame.esm.js');
        expect(emittedByName['content-scripts/videoSubtitleFrame.js']).toContain('__fluentReadBoot');
        expect(Object.keys(bundle).filter((name) => name.startsWith('assets/cs-'))).toEqual([]);
        expect((bundle['content-scripts/chunks/content.esm.js'] as {code?: string}).code).not.toContain('assets/cs-');
        for (const item of Object.values(bundle)) {
            if (item.type === 'chunk') expect(item.viteMetadata.importedCss.size).toBe(0);
        }

        // Verify docGuard executes before import() in content.js
        const runLoader = (doc: unknown) => {
            const urls: string[] = [];
            const getURL = (path: string) => {
                urls.push(path);
                return `chrome-extension://id/${path}`;
            };
            const code = emittedByName['content-scripts/content.js']!.replace(
                'import(u)',
                'Promise.resolve({__fluentReadBoot(){}})',
            );
            const fn = new Function('browser', 'document', 'globalThis', code);
            fn({runtime: {id: 'ext-id', getURL}}, doc, {});
            return urls;
        };
        expect(runLoader({contentType: 'application/json', documentElement: null})).toEqual([]);
        expect(runLoader({contentType: '', documentElement: {namespaceURI: 'http://www.w3.org/2000/svg'}})).toEqual([]);
        expect(runLoader({contentType: 'text/html', documentElement: null})).toEqual(['content-scripts/chunks/content.esm.js']);

        // Verify file:// with opaque origin ("null") still boots __fluentReadBoot (#1827)
        let fileBootCount = 0;
        const fileBoot = () => { fileBootCount += 1; };
        const fileLoaderCode = emittedByName['content-scripts/content.js']!.replace(
            'import(u)',
            'Promise.resolve({__fluentReadBoot: globalThis.__testBoot})',
        );
        new Function('browser', 'document', 'globalThis', fileLoaderCode)(
            {runtime: {id: 'ext-id', getURL: (p: string) => `chrome-extension://id/${p}`}},
            {contentType: 'text/html', documentElement: null},
            {location: {origin: 'null', protocol: 'file:'}, __testBoot: fileBoot},
        );
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        expect(fileBootCount).toBe(1);

        // When content has zero static CSS, loader omits fetch entirely and returns ""
        const emptyCssEmitted: Array<{type: 'asset'; fileName: string; source: string}> = [];
        const emptyCssBundle: Record<string, any> = {
            'content-scripts/chunks/content.esm.js': {
                type: 'chunk',
                fileName: 'content-scripts/chunks/content.esm.js',
                code: '',
                imports: [],
                dynamicImports: [],
                viteMetadata: {importedCss: new Set()},
            },
            'content-scripts/chunks/neteaseMailFrame.esm.js': {type: 'chunk', fileName: 'content-scripts/chunks/neteaseMailFrame.esm.js', imports: [], dynamicImports: [], viteMetadata: {importedCss: new Set()}},
            'content-scripts/chunks/supportedFrame.esm.js': {type: 'chunk', fileName: 'content-scripts/chunks/supportedFrame.esm.js', imports: [], dynamicImports: [], viteMetadata: {importedCss: new Set()}},
            'content-scripts/chunks/videoSubtitleFrame.esm.js': {type: 'chunk', fileName: 'content-scripts/chunks/videoSubtitleFrame.esm.js', imports: [], dynamicImports: [], viteMetadata: {importedCss: new Set()}},
        };
        plugin.generateBundle.handler.call({emitFile: (file) => emptyCssEmitted.push(file)}, {}, emptyCssBundle);
        const emptyContentJs = emptyCssEmitted.find(item => item.fileName === 'content-scripts/content.js')!.source;
        expect(emptyContentJs).toContain('()=>Promise.resolve("")');
        expect(emptyContentJs).not.toContain('loadContentUiCss');

        expect(() => plugin.generateBundle.handler.call({emitFile: () => undefined}, {}, {}))
            .toThrow(/ESM 入口缺失/u);
        expect(() => plugin.generateBundle.handler.call({emitFile: () => undefined}, {}, {
            'content-scripts/chunks/domain-parser-deadbeef.js': {
                type: 'chunk',
                fileName: 'content-scripts/chunks/domain-parser-deadbeef.js',
                code: '',
            },
        })).toThrow(/domain-parser/u);
    });

    it('subframeSiteRulesBuildPlugin 覆盖任意层级相对路径与查询串，nonFirefoxThunderbirdStubBuildPlugin 仅替空非 Firefox Thunderbird 依赖', () => {
        const siteRules = viteHelpers.subframeSiteRulesBuildPlugin('/repo');
        expect(siteRules.resolveId('@/src/core/site-rules/domain')).toBe('/repo/src/core/site-rules/subframeDomain.ts');
        expect(siteRules.resolveId('@/src/core/site-rules/domain.ts?v=1')).toBe('/repo/src/core/site-rules/subframeDomain.ts');
        expect(siteRules.resolveId('../site-rules/domain', '/repo/src/core/config/writing.ts')).toBe('/repo/src/core/site-rules/subframeDomain.ts');
        expect(siteRules.resolveId('../../site-rules/domain', '/repo/src/core/config/model/normalizeInputAndShortcuts.ts')).toBe('/repo/src/core/site-rules/subframeDomain.ts');
        expect(siteRules.resolveId('./domain', '/repo/src/core/site-rules/index.ts')).toBe('/repo/src/core/site-rules/subframeDomain.ts');
        expect(siteRules.resolveId('./domain', '\0virtual:entry')).toBeNull();
        expect(siteRules.resolveId('./other', '/repo/src/core/site-rules/index.ts')).toBeNull();

        const tbStub = viteHelpers.nonFirefoxThunderbirdStubBuildPlugin();
        expect(tbStub.name).toBe('fluentread-non-firefox-thunderbird-stub');
        const runtimeId = tbStub.resolveId('./thunderbirdMessageRuntime', '/repo/src/app/background/messageRuntime.ts');
        expect(runtimeId).toBe('\0fluentread-thunderbird-runtime-stub');
        expect(tbStub.resolveId('@/src/app/background/thunderbirdMessageRuntime')).toBe(runtimeId);
        expect(tbStub.resolveId('./thunderbirdMessageRuntime', '/repo/src/app/popup/PopupApp.vue')).toBeNull();
        const runtimeCode = tbStub.load(runtimeId!);
        expect(runtimeCode).toContain('export function createThunderbirdBackgroundHandlers() { return []; }');
        expect(runtimeCode).toContain('export function installThunderbirdMessageRuntime()');

        const popupMsgId = tbStub.resolveId('@/src/core/i18n/messages/thunderbirdPopup');
        expect(popupMsgId).toBe('\0fluentread-thunderbird-popup-messages-stub');
        expect(tbStub.resolveId('../i18n/messages/thunderbirdPopup.ts?v=1', '/repo/src/core/config/index.ts')).toBe(popupMsgId);
        const popupMsgCode = tbStub.load(popupMsgId!);
        expect(popupMsgCode).toContain('export function getThunderbirdPopupMessages() { return EMPTY; }');
        expect(tbStub.load('\0unrelated')).toBeNull();

        const prunedContent: {plugins?: unknown[]} = {plugins: [tbStub, {name: 'keep'}]};
        viteHelpers.pruneEntrypointVitePlugins([{type: 'content-script', name: 'content'}], prunedContent);
        expect(prunedContent.plugins).toEqual([{name: 'keep'}]);
    });

    it('共享内容脚本真实动态导入带 CSS 模块时不向宿主文档注入 <link> 预加载助手', async () => {
        const virtualEntry = '\0test-cs-preload-entry.js';
        const virtualLazy = '\0test-cs-preload-lazy.js';
        const virtualCss = '\0test-cs-preload-lazy.css';
        const harness: Plugin = {
            name: 'test-cs-preload-harness',
            enforce: 'pre',
            resolveId(id) {
                if (id === virtualEntry || id === virtualLazy || id === virtualCss) return id;
                return null;
            },
            load(id) {
                if (id === virtualEntry) return `export const openPanel = () => import(${JSON.stringify(virtualLazy)});`;
                if (id === virtualLazy) return `import ${JSON.stringify(virtualCss)}; export const panel = "ready";`;
                if (id === virtualCss) return '.fr-lazy-panel{color:red;}';
                return null;
            },
        };
        const csPlugin = viteHelpers.sharedContentScriptBuildPlugin([], true);
        const result = await viteBuild({
            configFile: false,
            logLevel: 'error',
            plugins: [
                harness,
                {
                    name: csPlugin.name,
                    resolveId: csPlugin.resolveId,
                    load: csPlugin.load,
                } as Plugin,
            ],
            build: {
                write: false,
                target: 'chrome137',
                minify: false,
                modulePreload: false,
                rolldownOptions: {
                    input: virtualEntry,
                    preserveEntrySignatures: 'strict',
                    output: {format: 'es'},
                },
            },
        });
        const first = Array.isArray(result) ? result[0]! : result;
        if (!('output' in first)) throw new Error('Expected RollupOutput');
        const bundledJs = first.output
            .filter((item): item is Extract<typeof item, {type: 'chunk'}> => item.type === 'chunk')
            .map((chunk) => chunk.code)
            .join('\n');
        expect(bundledJs).not.toContain('modulepreload');
        expect(bundledJs).not.toContain('vite:preloadError');
        expect(bundledJs).not.toContain('document.head.appendChild');
    }, 20_000);

    it('resolveMinimalOnnxWasmPair 与 resolveMinimalWllamaWasmPath 绝不自动发现 .wxt/minimal-wasm/，默认打包原版 WebGPU ORT 与 Wllama', () => {
        const fakeRoot = createTempDir('fluentread-no-autodiscover-');
        mkdirSync(join(fakeRoot, '.wxt/minimal-wasm/ort'), {recursive: true});
        mkdirSync(join(fakeRoot, '.wxt/minimal-wasm/wllama'), {recursive: true});
        writeFileSync(join(fakeRoot, '.wxt/minimal-wasm/ort/ort-wasm-simd-threaded.jspi.mjs'), 'export default () => {};');
        writeFileSync(join(fakeRoot, '.wxt/minimal-wasm/ort/ort-wasm-simd-threaded.jspi.wasm'), new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
        writeFileSync(join(fakeRoot, '.wxt/minimal-wasm/wllama/wllama.wasm'), new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));

        expect(assetHelpers.resolveMinimalOnnxWasmPair(fakeRoot, 'jspi', {})).toBeNull();
        expect(assetHelpers.resolveMinimalWllamaWasmPath(fakeRoot, {})).toBeNull();
    });

    it('resolveMinimalWllamaWasmPath 仅在存在有效校验清单时自动启用最小化 wllama.wasm，并支持 0 显式关闭与显式路径覆盖', async () => {
        const {createHash} = await import('node:crypto');
        const fakeRoot = createTempDir('fluentread-verified-wllama-');
        const wllamaDir = join(fakeRoot, '.wxt/minimal-wasm/wllama');
        mkdirSync(wllamaDir, {recursive: true});
        const wasmBytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
        const wasmPath = join(wllamaDir, 'wllama.wasm');
        writeFileSync(wasmPath, wasmBytes);
        const manifest = {
            schemaVersion: 1,
            target: 'wllama',
            abiVersion: '3.6.1',
            files: {
                'wllama.wasm': {
                    bytes: wasmBytes.byteLength,
                    sha256: createHash('sha256').update(wasmBytes).digest('hex'),
                },
            },
        };
        writeFileSync(join(wllamaDir, 'minimal-wasm-manifest.wllama.json'), JSON.stringify(manifest));

        expect(assetHelpers.resolveMinimalWllamaWasmPath(fakeRoot, {})).toBe(wasmPath);
        expect(assetHelpers.resolveMinimalWllamaWasmPath(fakeRoot, {FLUENTREAD_MINIMAL_WLLAMA_WASM_PATH: '0'})).toBeNull();
        expect(assetHelpers.resolveMinimalWllamaWasmPath(fakeRoot, {FLUENTREAD_MINIMAL_WLLAMA_WASM_PATH: wasmPath})).toBe(wasmPath);

        // Corrupt manifest digest must reject even on auto-discovery path
        writeFileSync(join(wllamaDir, 'minimal-wasm-manifest.wllama.json'), JSON.stringify({
            ...manifest,
            files: {'wllama.wasm': {bytes: wasmBytes.byteLength, sha256: '0'.repeat(64)}},
        }));
        expect(() => assetHelpers.resolveMinimalWllamaWasmPath(fakeRoot, {})).toThrow(/SHA-256 mismatch/);
    });
});
