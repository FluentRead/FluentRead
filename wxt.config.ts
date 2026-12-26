import fs from 'fs';
import {resolve} from 'path';
import {transformSync} from 'esbuild';
import vue from '@vitejs/plugin-vue';
import {loadEnv, type PluginOption} from 'vite';
import {defineConfig, type ConfigEnv, type UserManifest} from 'wxt';
import {resolveBrowserCapabilities} from './src/platform/browser/capabilities';
import {resolveFluentReadCloudEnabled} from './src/platform/fluentread-cloud/types';
import {sharedOnnxBuildPlugin, sharedOnnxDist} from './scripts/wasm/manga-onnx-build';
import {entitiesSlimBuildPlugin} from './scripts/wasm/entities-slim-build';
import {kokoroPhonemizerBuildPlugin} from './scripts/wasm/kokoro-phonemizer-build';
import {kokoroTransformersBuildPlugin} from './scripts/wasm/kokoro-transformers-build';
import {transformersV3SlimBuildPlugin} from './scripts/wasm/transformers-v3-slim-build';
import {compactChineseCatalogBuildPlugin} from './scripts/i18n/scopedChineseCatalogPlugin';
import {getPopupScopeCatalog} from './scripts/i18n/popupScopedCatalog';
import {workerPreloadBuildPlugin} from './scripts/wasm/worker-preload-build';
import {prepareStrippedWasmFile} from './scripts/wasm/wasm-section-strip';
import {packageOverrideOnnxDiagnostics, packageWasmDiagnostics} from './scripts/wasm/package-diagnostics';
import {compactExtensionZip} from './scripts/wasm/compact-extension-zip';
import {consolidatePublicAssetNotices, consolidateThirdPartyNotices} from './scripts/wasm/consolidate-notices-build';
import {createDeepLXRuntimeBuildPlugin} from './scripts/testing/deeplx-runtime-build';
import {defuddleEntityBuildPlugin} from './scripts/testing/defuddle-entity-build';
import {dictionaryScriptBuildPlugin} from './scripts/testing/dictionary-script-build';
import {extensionCspBuildPlugin} from './scripts/testing/extension-csp-build';
import {checkExtensionSize} from './scripts/testing/extension-size-budget';
import {fontkitSlimBuildPlugin} from './scripts/testing/fontkit-slim-build';
import {francRuntimeBuildPlugin} from './scripts/testing/franc-runtime-build';
import {createPdfReaderBidiBuildPlugin} from './scripts/testing/pdfjs-bidi-build';
import {createReadingDictionaryAliases} from './scripts/testing/reading-annotation-build';
import {wllamaExtensionWorker} from './scripts/testing/wllama-extension-build';
import {
    configureSafariBackgroundPage,
    configureSafariManifest,
    configureStableContentUiResources,
    createChromiumManifest,
    createExtensionWebAccessibleResources,
    createFirefoxManifest,
    createGoogleDriveManifest,
    createSafariBackgroundPage,
    createSafariManifest,
    EXTENSION_HOST_PERMISSIONS,
    resolveDropboxAppKey,
    resolveGoogleDriveWebClientId,
    resolveOneDriveClientId,
    resolveOnnxWasmVariant,
    SAFARI_HOST_PERMISSIONS,
} from './scripts/testing/wxt-manifest-helpers';
import {
    attachRolldownTransformFilters,
    configureContentScriptVuePlugin,
    configureExtensionUiChunks,
    configureSharedContentScriptBuild,
    disabledFluentReadCloudRuntimeStubBuildPlugin,
    extendExtensionBackgroundBridgeConfig,
    extendExtensionSharedContentBridgeConfig,
    extendRemoteConfigBuildConfig,
    extendScopedChineseCatalogBuildConfig,
    extendSubframePageContextBuildConfig,
    extendSubframeSiteCatalogBuildConfig,
    extendSubframeSiteRulesBuildConfig,
    groupContentScriptRuntimes,
    groupModuleWorkers,
    hasExtensionUiPages,
    hasModuleBackgroundGroup,
    mergeModuleWorkersIntoExtensionPages,
    nonFirefoxThunderbirdStubBuildPlugin,
    pdfjsModernBuildPlugin,
    pdfLibPakoDedupBuildPlugin,
    pdfLibStandardFontsSlimBuildPlugin,
    pruneEntrypointVitePlugins,
    remoteConfigStorageBuildPlugin,
    sharedContentScriptBuildPlugin,
    subframePageContextBuildPlugin,
    subframeSiteCatalogBuildPlugin,
    subframeSiteRulesBuildPlugin,
    tldtsLabelTextNoInlineBuildPlugin,
} from './scripts/testing/wxt-vite-helpers';
import {
    assertNoSafariDisallowedOutputAssets,
    collectStaticExtensionPublicAssets,
    escapeExtensionNoncharacters,
    finalizeAndVerifyExtensionZip,
    finalizeExtensionZip,
    isFastZipEnabled,
    pruneSafariDisallowedPublicAssets,
    resolveExtensionBuildBudget,
    resolveMinimalOnnxWasmPair,
    safariAboutImagesStubBuildPlugin,
} from './scripts/testing/wxt-asset-helpers';

export {
    resolveOnnxWasmVariant,
    createSafariBackgroundPage,
    configureSafariBackgroundPage,
    configureSafariManifest,
    configureStableContentUiResources,
    assertNoSafariDisallowedOutputAssets,
    finalizeExtensionZip,
    isFastZipEnabled,
    pruneSafariDisallowedPublicAssets,
    safariAboutImagesStubBuildPlugin,
    disabledFluentReadCloudRuntimeStubBuildPlugin,
    extendExtensionBackgroundBridgeConfig,
    remoteConfigStorageBuildPlugin,
    extendRemoteConfigBuildConfig,
    subframePageContextBuildPlugin,
    extendSubframePageContextBuildConfig,
    subframeSiteCatalogBuildPlugin,
    extendSubframeSiteCatalogBuildConfig,
    subframeSiteRulesBuildPlugin,
    extendSubframeSiteRulesBuildConfig,
    extendScopedChineseCatalogBuildConfig,
    pruneEntrypointVitePlugins,
    configureContentScriptVuePlugin,
    attachRolldownTransformFilters,
    groupModuleWorkers,
    groupContentScriptRuntimes,
    nonFirefoxThunderbirdStubBuildPlugin,
    sharedContentScriptBuildPlugin,
    configureSharedContentScriptBuild,
    configureExtensionUiChunks,
};

const packageJson = JSON.parse(fs.readFileSync(resolve(__dirname, 'package.json'), 'utf-8'));
const firefoxRunnerBinary = process.env.FLUENTREAD_FIREFOX_RUNNER_BINARY;
const firefoxRunnerProfile = process.env.FLUENTREAD_FIREFOX_RUNNER_PROFILE;
const firefoxRunnerStartUrl = process.env.FLUENTREAD_FIREFOX_RUNNER_START_URL;

/** 根据编译目标能力生成权限，避免 Firefox/MV2 产物声明不可用的 Offscreen API。 */
export function createExtensionManifest(
    env: Pick<ConfigEnv, 'browser' | 'manifestVersion'>,
): UserManifest {
    const capabilities = resolveBrowserCapabilities(env);
    return {
        name: '__MSG_extensionName__',
        description: '__MSG_extensionDescription__',
        default_locale: 'en',
        ...(['chrome', 'edge', 'firefox'].includes(env.browser) ? {
            commands: {
                'open-translation-window': {description: '__MSG_commandOpenTranslationWindow__'},
                'cycle-favorite-translation-services': {description: '__MSG_commandCycleFavoriteTranslationServices__'},
            },
        } : {}),
        permissions: [
            ...(env.manifestVersion === 3 ? ['scripting'] : []),
            'storage',
            'unlimitedStorage',
            'alarms',
            'contextMenus',
            'declarativeNetRequestWithHostAccess',
            ...(env.browser === 'safari' ? ['activeTab'] : []),
            ...(['chrome', 'edge', 'firefox'].includes(env.browser) ? ['identity'] : []),
            ...(capabilities.offscreenDocument ? ['offscreen'] : []),
        ],
        content_security_policy: {
            // 扩展页面只执行自身静态脚本和 WASM；本地 TTS Worker 通过打包的
            // 静态 MJS 与随包原始 CPU/WebGPU WASM（Edge 商店拒绝嵌套压缩文件），不放宽到 blob 脚本。
            extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self';",
        },
        host_permissions: env.browser === 'safari' ? [...SAFARI_HOST_PERMISSIONS] : [...EXTENSION_HOST_PERMISSIONS],
        web_accessible_resources: createExtensionWebAccessibleResources(env),
        ...createChromiumManifest(env),
        ...createFirefoxManifest(env),
        ...createSafariManifest(env),
        ...createGoogleDriveManifest(env),
    } as UserManifest;
}

let cachedBuildStaticSetup: {
    alias: ReturnType<typeof createReadingDictionaryAliases>;
    plugins: PluginOption[];
} | undefined;
let moduleBackgroundBridgeEnabled = false;

function getBuildStaticSetup() {
    if (!cachedBuildStaticSetup) {
        cachedBuildStaticSetup = {
            alias: createReadingDictionaryAliases(__dirname),
            plugins: [
                dictionaryScriptBuildPlugin(),
                createDeepLXRuntimeBuildPlugin(__dirname),
                createPdfReaderBidiBuildPlugin(__dirname),
                pdfjsModernBuildPlugin(__dirname),
                pdfLibStandardFontsSlimBuildPlugin(),
                pdfLibPakoDedupBuildPlugin(__dirname),
                entitiesSlimBuildPlugin(__dirname),
                tldtsLabelTextNoInlineBuildPlugin(),
                extensionCspBuildPlugin(),
                fontkitSlimBuildPlugin(),
                defuddleEntityBuildPlugin(),
                francRuntimeBuildPlugin(),
                sharedOnnxBuildPlugin(),
                kokoroTransformersBuildPlugin(),
                transformersV3SlimBuildPlugin(),
                kokoroPhonemizerBuildPlugin(),
                wllamaExtensionWorker(),
                escapeExtensionNoncharacters(),
            ],
        };
    }
    return cachedBuildStaticSetup;
}

const EXTENSION_BROWSER_TARGETS: Readonly<Record<string, string>> = {
    chrome: 'chrome137',
    edge: 'edge137',
    firefox: 'firefox140',
    safari: 'safari26',
};
const EXTENSION_DEFAULT_TARGETS = ['chrome137', 'edge137', 'firefox140', 'safari26'];

// WXT 配置参考：https://wxt.dev/api/config.html
export default defineConfig({
    modules: ['@wxt-dev/webextension-polyfill'],
    // Firefox 的开发 runner 使用一次性 profile；预置启动参数，避免每轮 UI
    // 回归都被 about:welcome 首次启动引导遮挡。仅影响 pnpm dev:firefox，
    // 不会写入用户 Firefox profile，也不会进入扩展发布产物。
    webExt: {
        disabled: process.env.FLUENTREAD_DISABLE_BROWSER_RUNNER === '1',
        binaries: firefoxRunnerBinary ? {firefox: firefoxRunnerBinary} : undefined,
        firefoxProfile: firefoxRunnerProfile || undefined,
        startUrls: [firefoxRunnerStartUrl || 'about:blank'],
        firefoxPref: {
            'browser.aboutwelcome.enabled': false,
            'browser.aboutwelcome.screens': '',
            'browser.startup.homepage_override.mstone': 'ignore',
            'browser.startup.homepage_override.buildID': 'ignore',
            'startup.homepage_override_url': 'about:blank',
            'startup.homepage_override_nimbus_disable_wnp': true,
            'browser.messaging-system.whatsNewPanel.enabled': false,
            'browser.startup.homepage': 'about:blank',
            'startup.homepage_welcome_url': 'about:blank',
            'startup.homepage_welcome_url.additional': '',
            'trailhead.firstrun.didSeeAboutWelcome': true,
            'trailhead.firstrun.branches': 'nofirstrun-exp',
            'browser.shell.checkDefaultBrowser': false,
        },
    },
    imports: {
        // Vue 模板不使用 WXT 自动导入；源文件的进一步过滤由 attachRolldownTransformFilters 在 Rolldown 原生侧执行。
        addons: {
            vueTemplate: false,
        },
    },
    vite: (env) => {
        const isProductionBuild = env.command === 'build' && env.mode === 'production';
        const staticSetup = getBuildStaticSetup();
        return {
            // 固定版本的本地分词算法通过缓存适配器读取纯数据，不采用供应商自带的网络加载器。
            resolve: {alias: staticSetup.alias},
            plugins: [
                ...staticSetup.plugins,
                ...(env.browser !== 'firefox' ? [nonFirefoxThunderbirdStubBuildPlugin()] : []),
                ...(!resolveFluentReadCloudEnabled({...loadEnv(env.mode, __dirname, 'VITE_'), ...process.env})
                    ? [disabledFluentReadCloudRuntimeStubBuildPlugin()]
                    : []),
                ...(env.browser === 'safari' ? [safariAboutImagesStubBuildPlugin()] : []),
                vue(),
            ],
            // WXT 默认在每个开发脚本中内联源码与 sourcemap；需要源码调试时显式开启。
            build: {
                // WXT 不展示 Vite 的 gzip 统计；实际产物和安装包继续由独立体积门禁校验。
                reportCompressedSize: false,
                // 扩展分块体积由 resolveExtensionBuildBudget 与 checkExtensionSize 精确字节门禁守护，
                // 提高 Vite 500 kB 默认提示阈值，避免按域合并的共享/懒加载块刷屏告警。
                chunkSizeWarningLimit: 1250,
                // 各目标浏览器已在 manifest 明确最低版本（Chrome/Edge 137、Firefox 140、Safari 26）。
                target: EXTENSION_BROWSER_TARGETS[env.browser] ?? EXTENSION_DEFAULT_TARGETS,
                // 源码层脱敏之外，生产构建也移除 console 和 debugger。
                ...(isProductionBuild ? {rolldownOptions: {output: {minify: {mangle: true, compress: {dropConsole: true, dropDebugger: true}}}}} : {}),
                ...(env.command === 'serve' ? {sourcemap: process.env.FLUENTREAD_DEV_SOURCEMAPS === '1' ? 'inline' as const : false} : {}),
            },
            define: {
                'process.env.VUE_APP_VERSION': JSON.stringify(packageJson.version),
                '__FLUENTREAD_ONNX_WASM_VARIANT__': JSON.stringify(resolveOnnxWasmVariant(env.browser)),
                '__FLUENTREAD_GOOGLE_WEB_CLIENT_ID__': JSON.stringify(resolveGoogleDriveWebClientId()),
                '__FLUENTREAD_ONEDRIVE_CLIENT_ID__': JSON.stringify(resolveOneDriveClientId()),
                '__FLUENTREAD_DROPBOX_APP_KEY__': JSON.stringify(resolveDropboxAppKey()),
                ...(isProductionBuild ? {
                    '__VUE_OPTIONS_API__': 'false',
                    '__VUE_PROD_DEVTOOLS__': 'false',
                    '__VUE_PROD_HYDRATION_MISMATCH_DETAILS__': 'false',
                } : {}),
            },
        };
    },
    manifest: createExtensionManifest,
    zip: {
        name: 'fluent-read',
        // 发布包默认采用标准 DEFLATE 最高压缩等级；显式设置 FLUENTREAD_ZIP_FAST=1 时切换为快速本地打包。
        compressionLevel: isFastZipEnabled() ? 1 : 9,
        // WXT 0.21 将 includeSources 作为白名单。仅包含复现扩展和审核所需的
        // 文件，点文件只明确允许 .nvmrc，避免带入 .env 等本地配置。
        includeSources: [
            '.nvmrc', 'LICENSE', 'README.md', 'PRIVACY.md', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.json', 'wxt.config.ts',
            'entrypoints/**', 'src/**', 'assets/interface-fonts/manifest.json', 'assets/interface-font-previews/**', 'public/**', 'scripts/**',
            'userscript/languages/*.json',
            'docs/development/service-icons.md', 'docs/guide/deepseek-harness.md',
        ],
        excludeSources: [
            'coverage/**',
            'scripts/run-*.cjs',
            'scripts/run-*.mjs',
            'scripts/site-translation/**',
            'scripts/quality/**',
            'scripts/testing/image-format-fixtures/**',
            'scripts/testing/run-*.cjs',
            'scripts/testing/evidence/**',
            '**/.DS_Store',
        ],
    },
    hooks: {
        'config:resolved': (wxt) => {
            // consola 在任意无关 DEBUG 环境变量存在时会默认升至 debug(4)，导致每次构建刷屏打印全部入口 AST；
            // 未显式开启 --debug 且未设置 CONSOLA_LEVEL 时钳制回 info(3)。
            if (!wxt.config.debug && !process.env.CONSOLA_LEVEL && wxt.logger.level > 3) {
                wxt.logger.level = 3;
            }
            // Chrome/Edge 发布包后续由 compactExtensionZip 无损重压全部 DEFLATE 条目（>=1 KiB Zopfli、<1 KiB 原生 L9），
            // WXT 阶段改为 L1 可省 ~1.45s 且不损失压缩率；Firefox 需同时打包未经重压的 sources.zip，默认保持 L9。
            if (wxt.config.browser !== 'firefox' && !isFastZipEnabled()) {
                wxt.config.zip.compressionLevel = 1;
            }
        },
        'build:manifestGenerated': (wxt, manifest) => {
            configureSafariBackgroundPage(wxt.config, manifest);
            configureSafariManifest(wxt.config, manifest);
            configureStableContentUiResources(wxt.config, manifest);
            // 保留 WXT 构建的侧边栏页面及权限，显示范围由打开操作注册。
            if (wxt.config.browser === 'chrome' || wxt.config.browser === 'edge') delete manifest.side_panel;
        },
        'zip:extension:done': async (wxt, zipPath) => {
            const preVerified = await finalizeAndVerifyExtensionZip(wxt.config.browser, zipPath);
            if (isFastZipEnabled()) {
                wxt.logger.warn('快速打包模式已启用（FLUENTREAD_ZIP_FAST=1 或非标签 PR CI）：跳过 Zopfli WASM 压缩，请勿用于商店发布');
                return;
            }
            const compact = await compactExtensionZip(zipPath, __dirname, {preVerified});
            wxt.logger.info(`WASM ZIP compression saved ${compact.savedBytes.toLocaleString('en-US')} bytes`);
        },
        'build:done': async (wxt) => {
            // 可选词典按需下载，不再为离线读音放宽安装包体积预算。
            if (fs.existsSync(resolve(wxt.config.outDir, 'reading-annotation'))) throw new Error('读音离线数据不得随扩展打包');
            assertNoSafariDisallowedOutputAssets(wxt.config.browser, wxt.config.outDir);
            consolidateThirdPartyNotices(wxt.config.outDir, {filterOrtNotices: false});
            const maxBytes = resolveExtensionBuildBudget(wxt.config.browser, wxt.config.command === 'serve');
            await checkExtensionSize(wxt.config.outDir, maxBytes);
        },
        'entrypoints:grouped': (_wxt, groups) => {
            groupModuleWorkers(groups);
            mergeModuleWorkersIntoExtensionPages(groups);
            groupContentScriptRuntimes(groups);
            moduleBackgroundBridgeEnabled = hasModuleBackgroundGroup(groups);
        },
        'vite:build:extendConfig': (entrypoints, viteConfig) => {
            extendRemoteConfigBuildConfig(entrypoints, viteConfig as {plugins?: unknown[]});
            extendExtensionSharedContentBridgeConfig(entrypoints, viteConfig as {plugins?: unknown[]});
            extendExtensionBackgroundBridgeConfig(entrypoints, viteConfig as {plugins?: unknown[]});
            extendSubframePageContextBuildConfig(entrypoints, viteConfig as {plugins?: unknown[]});
            extendSubframeSiteCatalogBuildConfig(entrypoints, viteConfig as {plugins?: unknown[]});
            extendSubframeSiteRulesBuildConfig(entrypoints, viteConfig as {plugins?: unknown[]});
            extendScopedChineseCatalogBuildConfig(entrypoints, viteConfig as {plugins?: unknown[]});
            if (hasExtensionUiPages(entrypoints)) {
                viteConfig.plugins = [
                    ...(viteConfig.plugins ?? []),
                    compactChineseCatalogBuildPlugin({
                        splitPopup: true,
                        root: __dirname,
                        getPopupCatalog: () => getPopupScopeCatalog(__dirname).zhCNMessages,
                    }),
                ];
            }
            pruneEntrypointVitePlugins(entrypoints, viteConfig as {plugins?: unknown[]});
            configureContentScriptVuePlugin(entrypoints, viteConfig as {plugins?: unknown[]});
            configureSharedContentScriptBuild(entrypoints, viteConfig);
            configureExtensionUiChunks(entrypoints, viteConfig, {
                enableModuleBackgroundBridge: moduleBackgroundBridgeEnabled,
            });
            // Vite 默认的动态导入预加载帮助器访问 window.dispatchEvent；合并了模块 Worker 与扩展 UI 页面的构建组改为双环境安全预加载器（Worker 零 DOM 透传、UI 页面保留 HTML modulepreload 并按需去重注入异步 CSS 与非阻塞 JS 预加载）。
            if (entrypoints.some(entrypoint =>
                (entrypoint.type === 'unlisted-script' && entrypoint.name !== 'videoPcmWorklet')
                || (entrypoint.type === 'background' && (entrypoint.options as {type?: unknown} | undefined)?.type === 'module'))) {
                viteConfig.build = {
                    ...viteConfig.build,
                    modulePreload: hasExtensionUiPages(entrypoints) ? {polyfill: false} : false,
                };
                viteConfig.plugins = [workerPreloadBuildPlugin(), ...(viteConfig.plugins ?? [])];
            }
            attachRolldownTransformFilters(viteConfig as {plugins?: unknown[]});
        },
        'build:publicAssets': (wxt, files) => {
            pruneSafariDisallowedPublicAssets(wxt.config.browser, files);
            const popupStartupIndex = files.findIndex((item) => item.relativeDest === 'popup-startup.js');
            const minifiedPopupStartup = transformSync(
                fs.readFileSync(resolve(__dirname, 'public/popup-startup.js'), 'utf8'),
                {
                    loader: 'js',
                    minify: true,
                    target: EXTENSION_BROWSER_TARGETS[wxt.config.browser] ?? EXTENSION_DEFAULT_TARGETS,
                    legalComments: 'none',
                },
            ).code;
            if (popupStartupIndex >= 0) {
                files[popupStartupIndex] = {relativeDest: 'popup-startup.js', contents: minifiedPopupStartup};
            } else {
                files.push({relativeDest: 'popup-startup.js', contents: minifiedPopupStartup});
            }
            files.push(...createSafariBackgroundPage(wxt.config));
            files.push(...collectStaticExtensionPublicAssets(__dirname));
            // JS 和 WASM 来自同一锁定版本（或通过 FLUENTREAD_MINIMAL_ORT_WASM_DIR 指定的同 ABI 最小化构建）；模型数据继续按需下载，执行代码只用包内资源。
            const onnxVariant = resolveOnnxWasmVariant(wxt.config.browser);
            const onnxMjs = `ort-wasm-simd-threaded.${onnxVariant}.mjs`;
            const onnxWasm = `ort-wasm-simd-threaded.${onnxVariant}.wasm`;
            const onnxOverride = resolveMinimalOnnxWasmPair(__dirname, onnxVariant);
            if (onnxOverride) {
                files.push({absoluteSrc: packageOverrideOnnxDiagnostics(__dirname, onnxOverride.mjsPath, onnxMjs), relativeDest: `fluent-read-ai/${onnxMjs}`});
                files.push({absoluteSrc: prepareStrippedWasmFile(__dirname, onnxOverride.wasmPath, onnxWasm), relativeDest: `fluent-read-ai/${onnxWasm}`});
            } else {
                const ortDist = sharedOnnxDist();
                files.push({absoluteSrc: packageWasmDiagnostics(__dirname, resolve(ortDist, onnxMjs), onnxMjs, 'onnx'), relativeDest: `fluent-read-ai/${onnxMjs}`});
                files.push({absoluteSrc: prepareStrippedWasmFile(__dirname, resolve(ortDist, onnxWasm), onnxWasm), relativeDest: `fluent-read-ai/${onnxWasm}`});
            }
            // 在写出磁盘前就地合并 third-party-notices/*，避免 build:done 删除零散文件引发 WXT 产物统计 ENOENT 告警。
            consolidatePublicAssetNotices(files, {filterOrtNotices: false});
        },
    },
});
