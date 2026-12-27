/**
 * @file userscript/vite.config.ts
 * 文件职责：独立油猴脚本（`fluent-read.user.js` + `fluent-read.meta.js`）的统一 Vite 5（`vite-userscript`）构建入口。
 * 主要内容：组合语言包压缩、浏览器全局 shim、分层 CSS 打包与别名裁剪，全量仅从 `vite-userscript` 导入以消除跨主版本混用。
 * 模块边界：仅服务 userscript 构建并保持既有命名导出兼容；不升级依赖，不影响扩展、Obsidian 或 Zotero 构建。
 */
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {basename, resolve} from 'node:path';
import vue from '@vitejs/plugin-vue';
import {defineConfig, type Plugin} from 'vite-userscript';
import {
    createUserscriptMetadata,
    DEFAULT_USERSCRIPT_DOWNLOAD_URL,
    DEFAULT_USERSCRIPT_UPDATE_URL,
} from './metadata';
import {createUserscriptCharacterDataCompressionPlugin} from './characterDataPlugin';
import {createUserscriptFrancDataCompressionPlugin} from './francDataPlugin';
import {francRuntimeBuildPlugin} from '../scripts/testing/franc-runtime-build';
import {createUserscriptTldtsDataCompressionPlugin} from './tldtsDataPlugin';
import {createUserscriptInlineCssCompressionPlugin} from './inlineCssPlugin';
import {createUserscriptAboutImagesCompressionPlugin} from './aboutImagesPlugin';
import {createUserscriptServiceBrandIconsCompressionPlugin} from './serviceBrandIconsPlugin';
import {createUserscriptQuickJsWasmCompressionPlugin} from './quickjsWasmPlugin';
import {createUserscriptSettingsDataPlugin} from './settingsDataPlugin';
import {createUserscriptTranslationCenterPlugin} from './translationCenterPlugin';
import {packLanguageUpdates, packMessageCatalog, packUiLanguageBundle} from './languageData';
import {gzipLargeStandaloneUserscriptData, gzipStandaloneUserscriptDataBest} from './buildGzip';
import {encodeUserscriptDataCompact, encodeUserscriptData} from './buildDataEncoding';
import type {RegisteredUiLanguage, UiLanguageBundle} from '../src/core/i18n/types';
import type {UserscriptLanguageUpdate} from './languageBundles';
import {createDeepLXRuntimeBuildPlugin} from '../scripts/testing/deeplx-runtime-build';
import {
    createUserscriptNoticeToolkit,
    executionGuardEnd,
    executionGuardStart,
    findDexieGlobalRegistration,
} from './vite-plugins/notices';
import {
    createUserscriptBrowserShimPlugin,
    findFreeBrowserGlobals as findFreeBrowserGlobalsForRoot,
    injectUserscriptBrowserImports as injectUserscriptBrowserImportsForRoot,
} from './vite-plugins/browserShimPlugin';
import {
    classifyUserscriptCssTier as classifyUserscriptCssTierForRoot,
    createUserscriptCssPlugins,
} from './vite-plugins/cssBundlePlugin';
import {
    createStandaloneOpenAITransportPluginForRoot,
    createUnwrapWxtEntrypointsPlugin,
    createUserscriptCatalogCompressionPluginForRoot,
    gzipStandaloneUiMessagesForRoot,
    serializeUiMessages,
} from './vite-plugins/catalogPlugin';

const root = resolve(__dirname, '..');
const packageJson = JSON.parse(fs.readFileSync(resolve(root, 'package.json'), 'utf8')) as {
    version: string;
    userscriptVersion: string;
};
const iconBytes = fs.readFileSync(resolve(root, 'public/icon/64.png'));
const iconDataUrl = `data:image/png;base64,${iconBytes.toString('base64')}`;
// 语言文件的内容哈希来自合并后的消息目录，固定到首次包含这些文件的提交。
const userscriptLanguageResourceCommit = 'ccc3a07ac6b15059b581a042b259c98352c11396';
// userscript/iconData.ts 仅识别 Base85 前缀 (~85:)，此处保持 Base85 编码以确保解码契约一致。
const iconMetaUrl = encodeUserscriptData(iconBytes);

function resolveHttpsReleaseUrl(envValue: string | undefined, fallback: string, label: string): string {
    const trimmed = envValue?.trim();
    if (!trimmed) return fallback;
    if (!/^https:\/\/[^\s]+$/u.test(trimmed)) {
        throw new Error(`${label} must be a valid https:// URL: ${trimmed}`);
    }
    return trimmed;
}

const updateUrl = resolveHttpsReleaseUrl(
    process.env.FLUENTREAD_USERSCRIPT_UPDATE_URL,
    DEFAULT_USERSCRIPT_UPDATE_URL,
    'FLUENTREAD_USERSCRIPT_UPDATE_URL',
);
const downloadUrl = resolveHttpsReleaseUrl(
    process.env.FLUENTREAD_USERSCRIPT_DOWNLOAD_URL,
    DEFAULT_USERSCRIPT_DOWNLOAD_URL,
    'FLUENTREAD_USERSCRIPT_DOWNLOAD_URL',
);
// 统一独立版零远程 @require，元数据图标与运行时图标均保持离线内嵌，并附带固定自动更新元信息。
const metadata = createUserscriptMetadata({
    version: packageJson.userscriptVersion,
    iconDataUrl,
    requires: [],
    updateUrl,
    downloadUrl,
});

export async function gzipStandaloneUiMessages(
    input: Uint8Array,
    compress = gzipLargeStandaloneUserscriptData,
): Promise<Buffer> {
    return gzipStandaloneUiMessagesForRoot(root, input, compress);
}

interface LoadedUserscriptLanguageBundles {
    UI_LANGUAGE_BUNDLES: Record<string, UiLanguageBundle | string>;
    zhCNMessages: Record<string, string>;
    currentUserscriptLanguageBundle: (language: RegisteredUiLanguage) => UiLanguageBundle;
    createUserscriptLanguageUpdate: (current: UiLanguageBundle, baseline: UiLanguageBundle) => UserscriptLanguageUpdate;
    userscriptPageMessages: <T extends Record<string, string>>(messages: T) => T;
}

// 避免静态导入 ./languageBundles 将 2.8 MB 固定多语 JSON 打包进 Vite 5 临时配置产物并重复读取；
// 通过 vite-userscript 的 esbuild 仅编译逻辑并将固定 JSON 替换为文件名，再按路径单次读取并校验。
async function loadUserscriptLanguageBundles(): Promise<LoadedUserscriptLanguageBundles> {
    const req = createRequire(import.meta.url);
    const viteUserscriptRequire = createRequire(req.resolve('vite-userscript'));
    const {build} = viteUserscriptRequire('esbuild') as {
        build: (options: Record<string, unknown>) => Promise<{outputFiles: Array<{text: string}>}>;
    };
    const result = await build({
        entryPoints: [resolve(root, 'userscript/languageBundles.ts')],
        bundle: true,
        platform: 'node',
        format: 'cjs',
        write: false,
        logLevel: 'silent',
        plugins: [{
            name: 'stub-pinned-userscript-languages',
            setup(builder: {onLoad: (opts: {filter: RegExp}, cb: (args: {path: string}) => {contents: string; loader: string}) => void}) {
                builder.onLoad({filter: /[/\\]userscript[/\\]languages[/\\][^/\\]+\.json$/}, args => ({
                    contents: `module.exports = ${JSON.stringify(basename(args.path))};`,
                    loader: 'js',
                }));
            },
        }],
    });
    const mod = {exports: {} as LoadedUserscriptLanguageBundles};
    new Function('exports', 'require', 'module', result.outputFiles[0]!.text)(mod.exports, req, mod);
    return mod.exports;
}

const {
    UI_LANGUAGE_BUNDLES,
    zhCNMessages,
    currentUserscriptLanguageBundle,
    createUserscriptLanguageUpdate,
    userscriptPageMessages,
} = await loadUserscriptLanguageBundles();

// 与中文内嵌目录一致，仅投影扩展文档页专用 key；固定远程与外部资源继续使用原 bundle。
const defaultMessageColumns = packMessageCatalog(userscriptPageMessages(zhCNMessages));
const compressedUiLanguageBundles: Record<string, string> = {};
const englishBundle = UI_LANGUAGE_BUNDLES['en-US'] as UiLanguageBundle | undefined;
const remoteUiLanguageBundles: Record<string, string> = {};
// 固定五语 JSON 只作为发布基线；所有当前修订由构建期差分自动携带。
const uiLanguageUpdates: Record<string, UserscriptLanguageUpdate> = {};
for (const [language, fileName] of Object.entries(UI_LANGUAGE_BUNDLES)) {
    if (language === 'en-US') continue;
    if (typeof fileName !== 'string') {
        throw new Error(`Expected pinned userscript language filename for ${language}`);
    }
    const filePath = resolve(root, 'userscript/languages', fileName);
    if (!fs.existsSync(filePath)) {
        throw new Error(`Userscript language data missing or stale: ${fileName}; run pnpm generate:userscript-languages`);
    }
    const raw = fs.readFileSync(filePath, 'utf8').trimEnd();
    const bundle = JSON.parse(raw) as UiLanguageBundle;
    const contents = JSON.stringify(bundle);
    const digest = createHash('sha256').update(contents).digest('hex').slice(0, 16);
    const expectedFileName = `${language}.${digest}.json`;
    if (expectedFileName !== fileName || raw !== contents) {
        throw new Error(`Userscript language data missing or stale: ${expectedFileName}; run pnpm generate:userscript-languages`);
    }
    remoteUiLanguageBundles[language] = fileName;
    uiLanguageUpdates[language] = createUserscriptLanguageUpdate(
        currentUserscriptLanguageBundle(language as RegisteredUiLanguage),
        bundle,
    );
}
const englishBundleInput = englishBundle
    ? Buffer.from(serializeUiMessages(packUiLanguageBundle(
        {...englishBundle, messages: userscriptPageMessages(englishBundle.messages)},
        defaultMessageColumns[0] as readonly string[],
        true,
    )))
    : undefined;
const languageUpdateInput = Buffer.from(serializeUiMessages(packLanguageUpdates(uiLanguageUpdates)));
const [englishBundleBytes, languageUpdateBytes] = await Promise.all([
    englishBundleInput
        ? gzipStandaloneUserscriptDataBest(englishBundleInput, root, {
            minimumSize: 65_536,
            variant: 'standalone-pako-vs-zopfli-v1',
        })
        : Promise.resolve<Buffer | undefined>(undefined),
    gzipStandaloneUiMessages(languageUpdateInput),
]);
if (englishBundleBytes) compressedUiLanguageBundles['en-US'] = encodeUserscriptDataCompact(englishBundleBytes);
const compressedUiLanguageUpdates = encodeUserscriptDataCompact(languageUpdateBytes);

const {wrapUserscriptEntry, bundledLibraryNotices} = createUserscriptNoticeToolkit(root, metadata);
const [splitUserscriptCss, bundleUserscriptCss] = createUserscriptCssPlugins({
    root,
    metadata,
    iconMetaUrl,
    wrapUserscriptEntry,
    bundledLibraryNotices,
});

export {
    bundledLibraryNotices,
    executionGuardEnd,
    executionGuardStart,
    findDexieGlobalRegistration,
    wrapUserscriptEntry,
};

export function createUserscriptCatalogCompressionPlugin(compressStandalone = gzipLargeStandaloneUserscriptData): Plugin {
    return createUserscriptCatalogCompressionPluginForRoot(
        root,
        defaultMessageColumns as readonly [readonly string[], unknown],
        compressStandalone,
    );
}

export function findFreeBrowserGlobals(code: string, id: string) {
    return findFreeBrowserGlobalsForRoot(code, id, root);
}

export function injectUserscriptBrowserImports(code: string, id: string): string | null {
    return injectUserscriptBrowserImportsForRoot(code, id, root);
}

export function classifyUserscriptCssTier(id: string): 'page' | 'options' {
    return classifyUserscriptCssTierForRoot(id, root);
}

export function createStandaloneOpenAITransportPlugin(): Plugin {
    return createStandaloneOpenAITransportPluginForRoot(root);
}

export const userscriptAliases = [
    // 模板的运行时能力门禁不会阻止 Vite 解析静态依赖；在构建边界排除扩展词典 Worker、可选 ECDICT 缓存下载器、导出 UI、端侧 AI 资源中心、云备份和扩展弹出面板布局编辑器。
    {find: /^\.\/DictionaryWorkspaceSettings\.vue$/u, replacement: resolve(root, 'userscript/dictionaryUi.ts')},
    {find: /^\.\/DictionaryCardTools\.vue$/u, replacement: resolve(root, 'userscript/dictionaryUi.ts')},
    {find: /^\.\/EdgeAiResourceHub\.vue$/u, replacement: resolve(root, 'userscript/dictionaryUi.ts')},
    {find: /^\.\/CloudConfigBackup\.vue$/u, replacement: resolve(root, 'userscript/dictionaryUi.ts')},
    {find: /^\.\/(?:FluentReadCloudSync|GoogleDriveSync|WebDavBackup|OneDriveSync|DropboxSync|GitHubGistSync|BrowserSyncBackup)\.vue$/u, replacement: resolve(root, 'userscript/dictionaryUi.ts')},
    {find: /^\.\/components\/PopupLayoutPreview\.vue$/u, replacement: resolve(root, 'userscript/dictionaryUi.ts')},
    {find: /^\.\/PopupLayoutEditor\.vue$/u, replacement: resolve(root, 'userscript/dictionaryUi.ts')},
    {find: /^\.\/LocalTtsSettings\.vue$/u, replacement: resolve(root, 'userscript/dictionaryUi.ts')},
    {find: /^\.\.\/LocalTranslationModelSettings\.vue$/u, replacement: resolve(root, 'userscript/dictionaryUi.ts')},
    {find: /^\.\/components\/ToolbarClickSetting\.vue$/u, replacement: resolve(root, 'userscript/dictionaryUi.ts')},
    {find: /^@\/src\/features\/document-translation\/content\/readerArticleCapture(?:\.ts)?$/u, replacement: resolve(root, 'userscript/unsupportedCapabilities.ts')},
    {find: /(?:^@\/src\/features\/document-translation\/content\/|^\.\/content\/)arxivHtmlPaperOverlay(?:\.ts)?$/u, replacement: resolve(root, 'userscript/unsupportedCapabilities.ts')},
    {find: /(?:^@\/src\/services\/translation\/context\/|^\.\/)readableExtractor(?:\.ts)?$/u, replacement: resolve(root, 'userscript/unsupportedCapabilities.ts')},
    {find: /^\.\/interfaceFontPreviews$/u, replacement: resolve(root, 'userscript/interfaceFontPreviews.ts')},
    {find: /^\.\/ecdictAsset$/u, replacement: resolve(root, 'userscript/ecdictAsset.ts')},
    // dexie 官方 ESM 入口把自身注册到跨 realm 共享的 globalThis[Symbol.for('Dexie')]，版本不一致时会在
    // 模块求值阶段直接抛错。脚本管理器（如 Safari 的 Userscripts）把脚本注入页面主 world，与宿主页面共享
    // 该注册表，必须换成不注册全局符号的入口，否则整个 bundle 会在入口处中断（issue #524）。
    {find: /^dexie$/u, replacement: resolve(root, 'userscript/dexie.ts')},
    {find: '@/src/platform/storage/credentialContext', replacement: resolve(root, 'userscript/credentialContext.ts')},
    {find: '@/src/platform/storage/configStorageRuntime', replacement: resolve(root, 'userscript/storage.ts')},
    {find: '@/src/platform/browser/safariSitePermissions', replacement: resolve(root, 'userscript/safariSitePermissions.ts')},
    {find: /^@\/src\/services\/harness\/generation(?:\.ts)?$/u, replacement: resolve(root, 'userscript/readingGeneration.ts')},
    // 扩展从本地资源读取界面语言；userscript 内嵌英文，其他语言从仓库静态 JSON 按需加载。
    {find: '@/src/platform/i18n/uiLanguageBundles', replacement: resolve(root, 'userscript/uiLanguageBundles.ts')},
    {find: /^@\/src\/core\/i18n\/messages\/learningCenter$/u, replacement: resolve(root, 'userscript/learningCenterMessages.ts')},
    {find: /^@\/src\/services\/translation\/context\/browser$/u, replacement: resolve(root, 'userscript/pageContext.ts')},
    {find: /^@\/src\/services\/translation\/context$/u, replacement: resolve(root, 'userscript/pageTranslationContext.ts')},
    // app/content 只依赖 feature 公开契约；在此边界替换，才能保证扩展专属 runtime 不进入产物。
    {find: '@/src/features/information-highlight/public', replacement: resolve(root, 'userscript/informationHighlight.ts')},
    {find: '@/src/features/area-translation/public', replacement: resolve(root, 'userscript/unsupportedCapabilities.ts')},
    {find: '@/src/features/image-translation/public', replacement: resolve(root, 'userscript/unsupportedCapabilities.ts')},
    {find: '@/src/features/image-translation/bridge/public', replacement: resolve(root, 'userscript/unsupportedCapabilities.ts')},
    {find: '@/src/features/video-subtitle/public', replacement: resolve(root, 'userscript/unsupportedCapabilities.ts')},
    {find: '@/src/features/vocabulary/content/public', replacement: resolve(root, 'userscript/unsupportedCapabilities.ts')},
    {find: '@/src/features/command-palette/public', replacement: resolve(root, 'userscript/unsupportedCapabilities.ts')},
    {find: '@/src/features/full-page-translation/ui/wholePageBarPublic', replacement: resolve(root, 'userscript/unsupportedCapabilities.ts')},
    // 仅关闭没有材料后台的附加采集；material/text/public 原文投影仍由真实模块提供。
    {find: /^@\/src\/features\/vocabulary\/material\/public$/u, replacement: resolve(root, 'userscript/materialCapture.ts')},
    // 完整设置保留真实收藏组件；运行时材料门禁之外，构建也不携带未支持的材料 UI/客户端。
    {find: /^@\/src\/features\/vocabulary\/ui\/public$/u, replacement: resolve(root, 'userscript/vocabularyUi.ts')},
    {find: '@/src/features/personal-corrections/public', replacement: resolve(root, 'userscript/unsupportedCapabilities.ts')},
    {find: '@/src/features/writing-assistant/public', replacement: resolve(root, 'userscript/writingAssistant.ts')},
    {find: /^\.\/chrome-translator$/u, replacement: resolve(root, 'userscript/chromeTranslator.ts')},
    {find: '@wxt-dev/storage', replacement: resolve(root, 'userscript/storage.ts')},
    {find: 'webextension-polyfill', replacement: resolve(root, 'userscript/browser.ts')},
    {find: 'wxt/utils/content-script-ui/shadow-root', replacement: resolve(root, 'userscript/shadow-root.ts')},
    {find: '@', replacement: root},
];

export default defineConfig({
    root,
    publicDir: false,
    plugins: [
        createStandaloneOpenAITransportPlugin(),
        createUserscriptTranslationCenterPlugin(root),
        createUserscriptSettingsDataPlugin(root, true, true, true),
        createDeepLXRuntimeBuildPlugin(root) as unknown as Plugin,
        francRuntimeBuildPlugin() as unknown as Plugin,
        createUnwrapWxtEntrypointsPlugin(root),
        createUserscriptCatalogCompressionPlugin(),
        createUserscriptCharacterDataCompressionPlugin(root, true, true),
        createUserscriptFrancDataCompressionPlugin(root, true, true, true),
        createUserscriptTldtsDataCompressionPlugin(root, true, true, true),
        createUserscriptAboutImagesCompressionPlugin(root, true, true),
        createUserscriptServiceBrandIconsCompressionPlugin(root, true, true),
        createUserscriptQuickJsWasmCompressionPlugin(root, true, true, true),
        createUserscriptBrowserShimPlugin(root),
        vue() as unknown as Plugin,
        splitUserscriptCss,
        bundleUserscriptCss,
        createUserscriptInlineCssCompressionPlugin(root, true, true),
    ],
    resolve: {
        alias: userscriptAliases,
    },
    define: {
        'process.env.NODE_ENV': JSON.stringify('production'),
        'process.env.VUE_APP_VERSION': JSON.stringify(packageJson.version),
        'process.env.VUE_APP_USERSCRIPT_VERSION': JSON.stringify(packageJson.userscriptVersion),
        'import.meta.env.BROWSER': JSON.stringify('userscript'),
        'import.meta.env.MANIFEST_VERSION': '2',
        __FLUENTREAD_USERSCRIPT_LANGUAGE_BUNDLES__: JSON.stringify(compressedUiLanguageBundles),
        __FLUENTREAD_USERSCRIPT_LANGUAGE_UPDATES__: JSON.stringify(compressedUiLanguageUpdates),
        __FLUENTREAD_USERSCRIPT_REMOTE_LANGUAGES__: JSON.stringify(remoteUiLanguageBundles),
        __FLUENTREAD_USERSCRIPT_RESOURCE_COMMIT__: JSON.stringify(userscriptLanguageResourceCommit),
    },
    build: {
        outDir: resolve(root, '.output/userscript'),
        emptyOutDir: true,
        // 发布体积由统一 verifier 检查，不重复压缩整份脚本来生成日志统计。
        reportCompressedSize: false,
        target: 'es2018',
        minify: 'esbuild',
        // 锁定的 CommonJS 26 默认 auto 会因条件 require 的分析时机改变 MD5 初始化包装。
        // 保留首次 require 的初始化顺序与循环依赖语义，使同源构建能稳定比较；不改库实现。
        commonjsOptions: {strictRequires: true},
        sourcemap: false,
        cssCodeSplit: false,
        assetsInlineLimit: Number.MAX_SAFE_INTEGER,
        lib: {
            entry: resolve(root, 'userscript/main.ts'),
            name: 'FluentReadUserscript',
            formats: ['iife'],
            fileName: () => 'fluent-read.user.js',
        },
        rollupOptions: {
            external: [],
            output: {
                inlineDynamicImports: true,
                entryFileNames: 'fluent-read.user.js',
            },
        },
    },
});
