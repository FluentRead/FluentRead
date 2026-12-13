import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {dirname, resolve} from 'node:path';
import vue from '@vitejs/plugin-vue';
import ts from 'typescript';
import {defineConfig, normalizePath, type Plugin} from 'vite';
import {transformWithEsbuild} from 'vite-userscript';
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
import {createUserscriptSettingsDataPlugin} from './settingsDataPlugin';
import {createUserscriptTranslationCenterPlugin} from './translationCenterPlugin';
import {packKeyColumn, packLanguageUpdates, packMessageCatalog, packUiLanguageBundle} from './languageData';
import {gzipLargeStandaloneUserscriptData, gzipUserscriptBuildData} from './buildGzip';
import {cacheUserscriptBuildGzip} from './buildCompressionCache';
import {encodeUserscriptDataCompact, encodeUserscriptData} from './buildDataEncoding';
import {UI_LANGUAGE_BUNDLES, zhCNMessages, currentUserscriptLanguageBundle, createUserscriptLanguageUpdate, userscriptPageMessages} from './languageBundles';
import type {RegisteredUiLanguage} from '../src/core/i18n/types';
import {createDeepLXRuntimeBuildPlugin} from '../scripts/testing/deeplx-runtime-build';

const root = resolve(__dirname, '..');
const packageJson = JSON.parse(fs.readFileSync(resolve(root, 'package.json'), 'utf8')) as {
    version: string;
    userscriptVersion: string;
};
const iconDataUrl = `data:image/png;base64,${fs.readFileSync(resolve(root, 'public/icon/64.png')).toString('base64')}`;
// 语言文件的内容哈希来自合并后的消息目录，固定到首次包含这些文件的提交。
const userscriptLanguageResourceCommit = 'ccc3a07ac6b15059b581a042b259c98352c11396';
const iconMetaUrl = encodeUserscriptData(fs.readFileSync(resolve(root, 'public/icon/64.png')));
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

// 界面词典只按 key 查询，稳定排序把相似 key 聚在一起，提高静态 JSON 压缩率；数组顺序保持原样。
function serializeUiMessages(value: unknown): string {
    return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
        ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item);
}

/** 独立版消息优先比较现有紧凑 gzip，再选择经构建 worker 校验的较小结果。 */
export async function gzipStandaloneUiMessages(
    input: Uint8Array,
    compress = gzipLargeStandaloneUserscriptData,
): Promise<Buffer> {
    if (compress === gzipLargeStandaloneUserscriptData) {
        return cacheUserscriptBuildGzip(input, root, async data => {
            const baseline = gzipUserscriptBuildData(data, undefined, true);
            const candidate = await compress(data, root);
            return candidate.byteLength < baseline.byteLength ? candidate : baseline;
        }, 'standalone-pako-vs-zopfli-v1');
    }
    const baseline = gzipUserscriptBuildData(input, undefined, true);
    const candidate = await compress(input, root);
    return candidate.byteLength < baseline.byteLength ? candidate : baseline;
}

// 与中文内嵌目录一致，仅投影扩展文档页专用 key；固定远程与外部资源继续使用原 bundle。
const defaultMessageColumns = packMessageCatalog(userscriptPageMessages(zhCNMessages));
const compressedUiLanguageBundles: Record<string, string> = {};
const englishBundle = UI_LANGUAGE_BUNDLES['en-US'];
if (englishBundle) {
    const input = Buffer.from(serializeUiMessages(packUiLanguageBundle(
        {...englishBundle, messages: userscriptPageMessages(englishBundle.messages)},
        defaultMessageColumns[0] as readonly string[],
        true,
    )));
    const bytes = await gzipLargeStandaloneUserscriptData(input, root);
    compressedUiLanguageBundles['en-US'] = encodeUserscriptDataCompact(bytes);
}
const remoteUiLanguageBundles = Object.fromEntries(Object.entries(UI_LANGUAGE_BUNDLES)
    .filter(([language]) => language !== 'en-US')
    .map(([language, bundle]) => {
        const contents = JSON.stringify(bundle);
        const digest = createHash('sha256').update(contents).digest('hex').slice(0, 16);
        const fileName = `${language}.${digest}.json`;
        const filePath = resolve(root, 'userscript/languages', fileName);
        if (!fs.existsSync(filePath) || fs.readFileSync(filePath, 'utf8').trimEnd() !== contents) {
            throw new Error(`Userscript language data missing or stale: ${fileName}; run pnpm generate:userscript-languages`);
        }
        return [language, fileName];
    }));
// 固定五语 JSON 只作为发布基线；所有当前修订由构建期差分自动携带。
const uiLanguageUpdates = Object.fromEntries(Object.entries(UI_LANGUAGE_BUNDLES).flatMap(([language, baseline]) => {
    if (language === 'en-US') return [];
    return [[language, createUserscriptLanguageUpdate(currentUserscriptLanguageBundle(language as RegisteredUiLanguage), baseline)]];
}));
const languageUpdateInput = Buffer.from(serializeUiMessages(packLanguageUpdates(uiLanguageUpdates)));
const languageUpdateBytes = await gzipStandaloneUiMessages(languageUpdateInput);
const compressedUiLanguageUpdates = encodeUserscriptDataCompact(languageUpdateBytes);

const unicodeNotice = `/*\n${fs.readFileSync(resolve(root, 'public/third-party-notices/unicode-17.0.0.txt'), 'utf8')}\n*/`;
const serviceIconsLicense = fs.readFileSync(resolve(root, 'public/third-party-notices/lobe-icons-MIT.txt'), 'utf8');
const tinycolorLicense = fs.readFileSync(resolve(root, 'public/third-party-notices/tinycolor-MIT.txt'), 'utf8');
const serviceIconsNotice = `/*\n${serviceIconsLicense}\n*/`;
const mitPermissionStart = 'Permission is hereby granted';
const normalizeNotice = (text: string) => text.replace(/\s+/gu, ' ').trim();
const mitTermsOffset = tinycolorLicense.indexOf(mitPermissionStart);
const mitTerms = mitTermsOffset < 0 ? '' : tinycolorLicense.slice(mitTermsOffset).trim();
const sharedMitMarker = '[Shared MIT terms below]';
const sharedMitTitle = 'Shared MIT permission and warranty terms for the references above:';
const sharedMitBlock = `/*\n${sharedMitTitle}\n${mitTerms}\n*/`;

const browserShimPath = resolve(root, 'userscript/browser.ts');
const projectRoot = `${normalizePath(root)}/`;
const siteCatalogDir = resolve(root, 'src/core/site-adaptation/catalog');
const siteCatalogFiles = new Set(['established.json', 'websites.json', 'profiles.json']
    .map((name) => resolve(siteCatalogDir, name)));
const compressedCatalogPrefix = '\0fluentread-userscript-site-catalog:';
const externalChineseMessagesId = '\0fluentread-userscript-zh-cn.js';

/** 只压缩站点规则与中文文案数据；产品逻辑仍留在可审查的 userscript 主文件中，并惰性解压避免每张网页同步执行 pako.inflate。 */
export function createUserscriptCatalogCompressionPlugin(compressStandalone = gzipLargeStandaloneUserscriptData): Plugin {
    const siteCatalogIndexPath = normalizePath(resolve(root, 'src/core/site-adaptation/catalog.ts'));
    const buildLazyProxy = (targetExpr: string, loaderName: string): string => [
        `new Proxy(${targetExpr}, {`,
        `  get(_t, p, r) { const target = ${loaderName}(); const v = Reflect.get(target, p, target); return typeof v === 'function' ? v.bind(target) : v; },`,
        `  has(_t, p) { return Reflect.has(${loaderName}(), p); },`,
        `  ownKeys() { return Reflect.ownKeys(${loaderName}()); },`,
        `  getOwnPropertyDescriptor(t, p) { const d = Reflect.getOwnPropertyDescriptor(${loaderName}(), p); if (!d) return undefined; return p === 'length' && Array.isArray(t) ? {configurable: false, enumerable: false, writable: true, value: d.value} : {configurable: true, enumerable: d.enumerable, writable: true, value: d.value}; },`,
        '})',
    ].join('\n');
    return {
        name: 'compress-userscript-site-catalog',
        enforce: 'pre',
        resolveId(source, importer) {
            // Vite 模块 ID 在 Windows 也是正斜杠；必须命中脚本词典，否则会引入整个扩展词典。
            if (source === './messages/zh-CN' && importer
                && resolve(importer.split('?')[0]) === resolve(root, 'src/core/i18n/index.ts')) return externalChineseMessagesId;
            if (!importer || !source.endsWith('.json')) return null;
            const sourcePath = resolve(dirname(importer.split('?')[0]), source);
            // 以 .js 结尾，避免 Vite 的 JSON 插件再次尝试解析虚拟模块源码。
            return siteCatalogFiles.has(sourcePath) ? `${compressedCatalogPrefix}${sourcePath}.js` : null;
        },
        load(id) {
            if (id === externalChineseMessagesId) {
                const contents = serializeUiMessages([packKeyColumn(defaultMessageColumns[0] as readonly string[]), defaultMessageColumns[1]]);
                const input = Buffer.from(contents);
                const emit = (compressedBytes: Buffer) => {
                    const compressed = encodeUserscriptDataCompact(compressedBytes);
                    return [
                        `/* Non-code Chinese UI messages; sha256 ${createHash('sha256').update(contents).digest('hex')}. */`,
                        "import {inflateWithPako} from '@/userscript/pakoRuntime';",
                        "import {decodeUserscriptData} from '@/userscript/dataEncoding';",
                        "import {registerDefaultMessageKeysLoader, restoreDefaultMessageColumns} from '@/userscript/defaultMessageData';",
                        `let cached;`,
                        `function load() { return cached ?? (cached = restoreDefaultMessageColumns(JSON.parse(inflateWithPako(decodeUserscriptData(${JSON.stringify(compressed)}))))); }`,
                        'registerDefaultMessageKeysLoader(load);',
                        `export const zhCNMessages = ${buildLazyProxy('{}', 'load')};`,
                    ].join('\n');
                };
                return gzipStandaloneUiMessages(input, compressStandalone).then(emit);
            }
            if (!id.startsWith(compressedCatalogPrefix)) return null;
            const sourcePath = id.slice(compressedCatalogPrefix.length, -'.js'.length);
            if (!siteCatalogFiles.has(sourcePath)) throw new Error(`Unexpected userscript site catalog: ${sourcePath}`);
            const parsedJson = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
            const isArrayPayload = Array.isArray(parsedJson);
            const contents = JSON.stringify(parsedJson);
            const data = Buffer.from(contents);
            const digest = createHash('sha256').update(contents).digest('hex');
            const emit = (bytes: Uint8Array) => {
                const compressed = encodeUserscriptDataCompact(bytes);
                return [
                    `/* Non-code site rules: ${normalizePath(sourcePath).slice(projectRoot.length)}; sha256 ${digest}. */`,
                    "import {inflateWithPako} from '@/userscript/pakoRuntime';",
                    "import {decodeUserscriptData} from '@/userscript/dataEncoding';",
                    'let cached;',
                    `function load() { return cached ?? (cached = JSON.parse(inflateWithPako(decodeUserscriptData(${JSON.stringify(compressed)})))); }`,
                    `export default ${buildLazyProxy(isArrayPayload ? '[]' : '{}', 'load')};`,
                ].join('\n');
            };
            // 站点目录使用构建期 worker；较大结果保留现有紧凑 gzip。
            if (compressStandalone === gzipLargeStandaloneUserscriptData) {
                return cacheUserscriptBuildGzip(data, root, async raw => {
                    const baseline = gzipUserscriptBuildData(raw, undefined, true);
                    const candidate = await compressStandalone(raw, root, 0);
                    return candidate.byteLength < baseline.byteLength ? candidate : baseline;
                }, 'standalone-catalog-pako-vs-zopfli-v1').then(emit);
            }
            const baseline = gzipUserscriptBuildData(data, undefined, true);
            return compressStandalone(data, root, 0)
                .then(candidate => emit(candidate.byteLength < baseline.byteLength ? candidate : baseline));
        },
        transform(code, id) {
            if (normalizePath(id.split('?')[0] ?? id) !== siteCatalogIndexPath) return null;
            const eagerPack = 'export const builtinSiteRulePack = Object.freeze({\n    version: 1,\n    profiles,\n    rules: [...established, ...websites],\n}) as SiteRulePack;';
            const eagerProtected = 'export const builtinProtectedRuleIds: ReadonlySet<string> = new Set(\n    (established as ReadonlyArray<{id: string}>).map((rule) => rule.id),\n);';
            if (!code.includes(eagerPack) || !code.includes(eagerProtected)) return null;
            const lazyPack = [
                'let cachedBuiltinRules: SiteRulePack["rules"] | undefined;',
                'export const builtinSiteRulePack = Object.freeze({',
                '    version: 1,',
                '    profiles,',
                '    get rules() { return cachedBuiltinRules ?? (cachedBuiltinRules = [...established, ...websites]); },',
                '}) as SiteRulePack;',
            ].join('\n');
            const lazyProtected = [
                'let cachedProtectedIds: ReadonlySet<string> | undefined;',
                'const getProtectedIds = () => cachedProtectedIds ?? (cachedProtectedIds = new Set((established as ReadonlyArray<{id: string}>).map((rule) => rule.id)));',
                'export const builtinProtectedRuleIds: ReadonlySet<string> = new Proxy(new Set<string>(), {',
                '    get(_t, p) { const s = getProtectedIds(); const v = Reflect.get(s, p, s); return typeof v === "function" ? v.bind(s) : v; },',
                '});',
            ].join('\n');
            return {
                code: code.replace(eagerPack, lazyPack).replace(eagerProtected, lazyProtected),
                map: null,
            };
        },
    };
}

// dexie 的官方入口以 Symbol.for('Dexie') 作为跨 realm 的单例注册表；该注册一旦进入油猴产物，
// 与宿主页面的 Dexie 副本撞上不同版本就会在入口处抛错。用产物文本兜底，防止别名将来被改坏。
const DEXIE_GLOBAL_REGISTRATION = /Symbol\s*\.\s*for\s*\(\s*(['"])Dexie\1\s*\)/u;

export function findDexieGlobalRegistration(code: string): boolean {
    return DEXIE_GLOBAL_REGISTRATION.test(code);
}

const compatibilityPreludeStart = '/* FluentRead userscript compatibility prelude:start */';
const compatibilityPreludeEnd = '/* FluentRead userscript compatibility prelude:end */';
export const executionGuardStart = '/* FluentRead userscript execution guard:start */';
export const executionGuardEnd = '/* FluentRead userscript execution guard:end */';

/** 仅在后续存在完整相同的 MIT 正文时共享图标授权；否则保留完整原文。 */
function serviceIconsNoticeForBundle(thirdPartyNotices: string): string {
    const iconStart = serviceIconsLicense.indexOf(mitPermissionStart);
    if (iconStart < 0 || !mitTerms || !thirdPartyNotices.includes(sharedMitBlock)
        || normalizeNotice(serviceIconsLicense.slice(iconStart)) !== normalizeNotice(mitTerms)) {
        return serviceIconsNotice;
    }
    return `/*\n${serviceIconsLicense.slice(0, iconStart).trimEnd()}\n\n${sharedMitMarker}\n*/`;
}

/** 只迁移 DeepLX transport 的内联许可，完整相同的正文才能复用独立版已有的授权。 */
function placeDeepLXRuntimeNotice(entryCode: string, thirdPartyNotices: string): {entryCode: string; thirdPartyNotices: string} {
    if (!mitTerms || !thirdPartyNotices.includes(sharedMitBlock)) return {entryCode, thirdPartyNotices};
    const notice = /\/\*! @license\s+MIT License\s+@deeplx\/core\s+[^*]+\*\//u.exec(entryCode)?.[0];
    const termsStart = notice?.indexOf(mitPermissionStart) ?? -1;
    if (!notice || termsStart < 0 || normalizeNotice(notice.slice(termsStart, -2)) !== normalizeNotice(mitTerms)) {
        return {entryCode, thirdPartyNotices};
    }
    const attribution = `${notice.slice(0, termsStart).trimEnd()}\n\n${sharedMitMarker}\n*/`;
    return {
        entryCode: entryCode.replace(notice, '\n'),
        thirdPartyNotices: thirdPartyNotices.replace(sharedMitBlock, () => `${attribution}\n${sharedMitBlock}`),
    };
}

export function wrapUserscriptEntry(entryCode: string, bootstrapCode: string, thirdPartyNotices = ''): string {
    const placed = placeDeepLXRuntimeNotice(entryCode, thirdPartyNotices);
    return [
        metadata,
        unicodeNotice,
        serviceIconsNoticeForBundle(thirdPartyNotices),
        ...(placed.thirdPartyNotices ? [placed.thirdPartyNotices] : []),
        executionGuardStart,
        'if (!globalThis.__fluentReadUserscriptBootstrapped) {',
        bootstrapCode,
        placed.entryCode,
        '}',
        executionGuardEnd,
    ].join('\n');
}

const openAIHttpId = normalizePath(resolve(root, 'src/providers/translation/ai-sdk/openai-http.ts'));
const isOpenAIHttpModule = (id: string) => normalizePath(id) === openAIHttpId;

export function bundledLibraryNotices(moduleIds: readonly string[]): string {
    const packageRoots = new Set<string>();
    for (const id of moduleIds) {
        if (id.startsWith('\0')) continue;
        const match = /^(.*\/node_modules\/\.pnpm\/[^/]+\/node_modules\/)(@[^/]+\/[^/]+|[^/]+)/u.exec(normalizePath(id));
        if (match) packageRoots.add(`${match[1]}${match[2]}`);
    }
    // 紧凑执行器按这些锁定上游的 HTTP/重试合同实现；即使通用 SDK 已裁掉，仍保留来源许可。
    if (moduleIds.some(isOpenAIHttpModule)) {
        const aiRoot = fs.realpathSync(resolve(root, 'node_modules/ai'));
        const aiRequire = createRequire(resolve(aiRoot, 'package.json'));
        packageRoots.add(normalizePath(aiRoot));
        packageRoots.add(normalizePath(fs.realpathSync(resolve(root, 'node_modules/@ai-sdk/openai-compatible'))));
        for (const name of ['@ai-sdk/provider', '@ai-sdk/provider-utils']) {
            packageRoots.add(normalizePath(dirname(dirname(aiRequire.resolve(name)))));
        }
    }
    // 仅合并 trim 后逐字相同的完整许可（含版权）；每个包的原始标题都保留，组按首次出现排序。
    const licenseGroups = new Map<string, string[]>();
    for (const packageRoot of [...packageRoots].sort()) {
        const manifest = JSON.parse(fs.readFileSync(resolve(packageRoot, 'package.json'), 'utf8')) as {
            name: string;
            version: string;
            license?: string;
            repository?: string | {url?: string};
        };
        const licenseFile = fs.readdirSync(packageRoot).find((name) => /^LICEN[CS]E(?:[.-].*)?$/iu.test(name));
        if (!manifest.license) throw new Error(`Missing bundled library license: ${manifest.name}`);
        const repository = typeof manifest.repository === 'string'
            ? manifest.repository
            : manifest.repository?.url;
        const licenseText = manifest.name === 'franc-min'
            ? fs.readFileSync(resolve(root, 'public/third-party-notices/franc-min-MIT.txt'), 'utf8').trim()
            : licenseFile
                ? fs.readFileSync(resolve(packageRoot, licenseFile), 'utf8').trim()
                : `License source: ${repository || `https://www.npmjs.com/package/${manifest.name}/v/${manifest.version}`}`;
        if (licenseText.includes('*/')) throw new Error(`Unsafe bundled library license comment: ${manifest.name}`);
        const heading = `${manifest.name} ${manifest.version} — ${manifest.license}`;
        const headings = licenseGroups.get(licenseText);
        if (headings) headings.push(heading);
        else licenseGroups.set(licenseText, [heading]);
    }
    let notices = [...licenseGroups].map(([licenseText, headings]) =>
        `/*\n${headings.join('\n')}\n${licenseText}\n*/`).join('\n');
    // 独立版包含不同版权及内嵌子依赖的同一 MIT 正文。分别共享双引号与单引号的
    // 完整版本，仅允许换行/空白差异；每个版权、来源和前后附加条款保留在原位置。
    if (!mitTerms) throw new Error('Canonical bundled MIT permission terms are missing');
    const variants = [
        {terms: mitTerms, marker: sharedMitMarker, title: sharedMitTitle},
        {
            terms: mitTerms.replace(/"/gu, "'"),
            marker: '[Shared single-quoted MIT terms below]',
            title: 'Shared single-quoted MIT permission and warranty terms for the references above:',
        },
    ];
    for (const variant of variants) {
        const escapedWords = variant.terms.split(/\s+/u).map(word => word.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'));
        const repeatedTerms = new RegExp(escapedWords.join('\\s+'), 'gu');
        if ([...notices.matchAll(repeatedTerms)].length < 2) continue;
        notices = notices.replace(repeatedTerms, variant.marker) + `\n/*\n${variant.title}\n${variant.terms}\n*/`;
    }
    return notices;
}

// Via 等旧内核可能缺少共享核心使用的基础方法；在单文件入口最前方注入小型兼容层。
const compatibilityPrelude = `(function () {
    if (typeof Object.fromEntries !== 'function') {
        Object.defineProperty(Object, 'fromEntries', {
            configurable: true,
            writable: true,
            value: function (entries) {
                var result = {};
                Array.from(entries).forEach(function (entry) {
                    Object.defineProperty(result, entry[0], {
                        configurable: true,
                        enumerable: true,
                        writable: true,
                        value: entry[1]
                    });
                });
                return result;
            }
        });
    }
    if (typeof Promise.allSettled !== 'function') {
        Object.defineProperty(Promise, 'allSettled', {
            configurable: true,
            writable: true,
            value: function (values) {
                return Promise.all(Array.from(values, function (value) {
                    return Promise.resolve(value).then(function (fulfilledValue) {
                        return {status: 'fulfilled', value: fulfilledValue};
                    }, function (reason) {
                        return {status: 'rejected', reason: reason};
                    });
                }));
            }
        });
    }
    if (typeof Array.prototype.flatMap !== 'function') {
        Object.defineProperty(Array.prototype, 'flatMap', {
            configurable: true,
            writable: true,
            value: function (callback, thisArg) {
                if (this === null || this === undefined) throw new TypeError('Array.prototype.flatMap called on null or undefined');
                if (typeof callback !== 'function') throw new TypeError('flatMap callback must be a function');
                var source = Object(this);
                var numericLength = Number(source.length) || 0;
                var length = Math.min(Math.max(Math.floor(numericLength), 0), 9007199254740991);
                var result = [];
                for (var index = 0; index < length; index += 1) {
                    if (!(index in source)) continue;
                    var mapped = callback.call(thisArg, source[index], index, source);
                    if (!Array.isArray(mapped)) {
                        result.push(mapped);
                        continue;
                    }
                    for (var mappedIndex = 0; mappedIndex < mapped.length; mappedIndex += 1) {
                        if (mappedIndex in mapped) result.push(mapped[mappedIndex]);
                    }
                }
                return result;
            }
        });
    }
}());`;

type BrowserGlobal = 'browser' | 'chrome';

function hasCandidateBrowserGlobalToken(code: string): boolean {
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, code);
    const templateBraceDepths: number[] = [];
    let prevToken = ts.SyntaxKind.Unknown;
    while (true) {
        let token = scanner.scan();
        if (token === ts.SyntaxKind.EndOfFileToken) return false;
        if (token === ts.SyntaxKind.TemplateHead) {
            templateBraceDepths.push(0);
        } else if (token === ts.SyntaxKind.OpenBraceToken && templateBraceDepths.length > 0) {
            templateBraceDepths[templateBraceDepths.length - 1] += 1;
        } else if (token === ts.SyntaxKind.CloseBraceToken && templateBraceDepths.length > 0) {
            const top = templateBraceDepths[templateBraceDepths.length - 1];
            if (top === 0) {
                token = scanner.reScanTemplateToken(false);
                if (token === ts.SyntaxKind.TemplateTail) templateBraceDepths.pop();
            } else {
                templateBraceDepths[templateBraceDepths.length - 1] = top - 1;
            }
        }
        if (token === ts.SyntaxKind.Identifier) {
            const text = scanner.getTokenValue();
            if ((text === 'browser' || text === 'chrome')
                && prevToken !== ts.SyntaxKind.DotToken
                && prevToken !== ts.SyntaxKind.QuestionDotToken) {
                return true;
            }
        }
        prevToken = token;
    }
}

/**
 * 借助 TypeScript 符号解析查找真正未绑定的 browser/chrome 标识符；属性名和类型引用
 * 不应触发注入，避免对普通业务对象产生误改写。
 */
export function findFreeBrowserGlobals(code: string, id: string): BrowserGlobal[] {
    // 没有候选时不建立编译器 program；仅 \u 才可能构成标识符 Unicode 转义。
    if (!code.includes('browser') && !code.includes('chrome') && !code.includes('\\u')) return [];
    if (!hasCandidateBrowserGlobalToken(code)) return [];
    const sourceFile = ts.createSourceFile(id, code, ts.ScriptTarget.Latest, true);
    const options: ts.CompilerOptions = {
        allowJs: true,
        module: ts.ModuleKind.ESNext,
        noLib: true,
        noResolve: true,
        target: ts.ScriptTarget.Latest,
    };
    const host: ts.CompilerHost = {
        fileExists: (fileName) => fileName === id,
        getCanonicalFileName: (fileName) => fileName,
        getCurrentDirectory: () => root,
        getDefaultLibFileName: () => '',
        getNewLine: () => '\n',
        getSourceFile: (fileName) => fileName === id ? sourceFile : undefined,
        readFile: (fileName) => fileName === id ? code : undefined,
        useCaseSensitiveFileNames: () => true,
        writeFile: () => undefined,
    };
    const checker = ts.createProgram([id], options, host).getTypeChecker();
    const found = new Set<BrowserGlobal>();
    const visit = (node: ts.Node): void => {
        if (ts.isIdentifier(node) && (node.text === 'browser' || node.text === 'chrome')) {
            const parent = node.parent;
            const isPropertyName = (ts.isPropertyAccessExpression(parent) && parent.name === node)
                || ((ts.isPropertyAssignment(parent)
                    || ts.isMethodDeclaration(parent)
                    || ts.isPropertyDeclaration(parent)
                    || ts.isPropertySignature(parent)
                    || ts.isMethodSignature(parent)) && parent.name === node);
            const isTypeOnlyReference = ts.isTypeReferenceNode(parent)
                || ts.isTypeQueryNode(parent)
                || ts.isQualifiedName(parent);
            if (!isPropertyName && !isTypeOnlyReference && !checker.getSymbolAtLocation(node)) {
                found.add(node.text);
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    return (['browser', 'chrome'] as const).filter((name) => found.has(name));
}

export function injectUserscriptBrowserImports(code: string, id: string): string | null {
    const [rawId, query = ''] = id.split('?', 2);
    const cleanId = normalizePath(rawId);
    const isScriptModule = /\.[cm]?[jt]sx?$/u.test(cleanId);
    const isVueScriptModule = cleanId.endsWith('.vue')
        && new URLSearchParams(query).get('type') === 'script';
    if (!cleanId.startsWith(projectRoot) || (!isScriptModule && !isVueScriptModule)) return null;

    const injected = findFreeBrowserGlobals(code, isVueScriptModule ? `${cleanId}.ts` : cleanId);
    if (injected.length === 0) return null;

    const specifiers = injected.map((name) => name === 'browser' ? 'default as browser' : 'chrome');
    return `import {${specifiers.join(', ')}} from ${JSON.stringify(browserShimPath)};\n${code}`;
}

/** 为项目内 TS/JS 与 Vue script 模块注入 userscript browser shim。 */
function injectUserscriptBrowserShim(): Plugin {
    return {
        name: 'inject-userscript-browser-shim',
        enforce: 'pre',
        transform(code, id) {
            const transformed = injectUserscriptBrowserImports(code, id);
            return transformed ? {code: transformed, map: null} : null;
        },
    };
}

/**
 * 构建期两层 CSS 分类：
 * - 'options'：Element Plus、Options/设置中心、词汇表/术语库/模型用量与预览字体/扩展皮肤样式，仅打开完整设置时惰性解压。
 * - 'page'：悬浮球、划词卡片、快捷面板（QuickPanel.vue）、进度面板、分享卡片与基础 Design Tokens，保持轻量首屏。
 */
export function classifyUserscriptCssTier(id: string): 'page' | 'options' {
    const cleanId = normalizePath(id.split('?', 1)[0]);
    if (/(?:^|\/)node_modules\/(?:(?:\.pnpm\/[^/]+\/node_modules\/)?)@?element-plus\//u.test(cleanId)) {
        return 'options';
    }
    const rel = cleanId.startsWith(projectRoot) ? cleanId.slice(projectRoot.length) : cleanId;
    if (
        rel.startsWith('src/app/options/')
        || rel.startsWith('src/features/settings/')
        || rel.startsWith('src/features/glossary/')
        || rel.startsWith('src/features/vocabulary/ui/')
        || rel.startsWith('src/features/model-usage/')
        || rel.startsWith('src/features/translation-stats/')
        || rel.startsWith('src/features/translation-center/')
        || rel === 'src/ui/styles/dialogs.css'
        || rel === 'src/ui/styles/feedback.css'
        || rel === 'src/ui/styles/interface-skins.css'
        || rel.startsWith('src/ui/styles/interface-skins/')
        || /^src\/ui\/components\/(?:UiSelect|GlossaryLibrarySelect|FeatureEnableCard|UiLanguageSelector|UiLanguageOnboarding|CustomHotkeyInput|TranslationLoadingPreview)\.vue$/u.test(rel)
    ) {
        return 'options';
    }
    return 'page';
}

function isBundledCssRequest(id: string): boolean {
    const [cleanId, query = ''] = id.split('?', 2);
    const params = new URLSearchParams(query);
    if (params.has('inline') || params.has('raw') || params.has('url')) return false;
    return cleanId.endsWith('.css') || (cleanId.endsWith('.vue') && params.get('type') === 'style');
}

const capturedOptionsCssByModule = new Map<string, string>();

/**
 * 运行在 vite:css 与 vite:css-post 之间（普通 plugin 阶段），按模块精确截留 Options CSS，
 * 避免 Element Plus、设置页与预览字体进入首屏 Page Core CSS。
 */
function splitUserscriptCss(): Plugin {
    return {
        name: 'split-userscript-css',
        buildStart() {
            capturedOptionsCssByModule.clear();
        },
        transform(code, id) {
            if (!isBundledCssRequest(id) || classifyUserscriptCssTier(id) !== 'options') return null;
            capturedOptionsCssByModule.set(id, code);
            return {code: '', map: null};
        },
    };
}

/**
 * 把两层 CSS（Page Core + Options）、Userscript 元数据和兼容层合并进唯一入口，并阻止扩展全局泄漏到产物。
 */
function bundleUserscriptCss(): Plugin {
    return {
        name: 'bundle-userscript-css',
        enforce: 'post',
        transform: {
            order: 'pre',
            handler(code, id) {
                // page.css 使用 ?inline 进入 JS，必须在 Vite CSS 转换前排除不可达的扩展来源提示。
                if (normalizePath(id.split('?', 1)[0]) !== normalizePath(resolve(root, 'src/app/content/page.css'))) return null;
                const withoutCorrectionBadge = code.replace(/\.fluent-read-bilingual-content\[data-fr-personal-correction="true"\]::after\s*\{[^}]*\}/gu, '');
                return withoutCorrectionBadge === code ? null : {code: withoutCorrectionBadge, map: null};
            },
        },
        generateBundle: {
            order: 'post',
            async handler(_options, bundle) {
                // 个人校订需要扩展后台作为唯一写入者；public 别名之外的直接导入也必须在构建期阻止。
                const correctionFeatureRoot = `${resolve(root, 'src/features/personal-corrections')}/`;
                const leakedCorrectionModule = Object.values(bundle)
                    .filter((item) => item.type === 'chunk')
                    .flatMap((item) => item.moduleIds)
                    .find((id) => id.startsWith(correctionFeatureRoot));
                if (leakedCorrectionModule) {
                    throw new Error(`Userscript bundle contains unsupported personal correction feature: ${leakedCorrectionModule}`);
                }

                const entry = Object.values(bundle).find((item) => item.type === 'chunk' && item.isEntry);
                if (!entry || entry.type !== 'chunk') throw new Error('Userscript entry chunk was not generated');

                const cssEntries = Object.entries(bundle).filter(([, item]) => item.type === 'asset' && item.fileName.endsWith('.css'));
                const pageCss = cssEntries.map(([, item]) => String(item.type === 'asset' ? item.source : '')).join('\n');
                const pageCssBytes = await gzipLargeStandaloneUserscriptData(Buffer.from(pageCss, 'utf8'), root);
                const compressedPageCss = encodeUserscriptDataCompact(pageCssBytes);
                cssEntries.forEach(([fileName]) => delete bundle[fileName]);

                const includedModuleIds = new Set(entry.moduleIds);
                const rawOptionsCss = [...capturedOptionsCssByModule.entries()]
                    .filter(([id]) => includedModuleIds.has(id))
                    .map(([, css]) => css.replace(/@charset\s+["'][^"']+["'];?/giu, ''))
                    .filter((css) => css.trim().length > 0)
                    .join('\n');
                let compressedOptionsCss = '';
                if (rawOptionsCss) {
                    const minifiedOptionsCss = (await transformWithEsbuild(
                        rawOptionsCss,
                        'userscript-options.css',
                        {loader: 'css', minify: true},
                    )).code;
                    const optionsCssBytes = await gzipLargeStandaloneUserscriptData(Buffer.from(minifiedOptionsCss, 'utf8'), root);
                    compressedOptionsCss = encodeUserscriptDataCompact(optionsCssBytes);
                }

                // 兼容层在 Vite 主产物之外拼接，也需压缩空白和局部变量；不改语法或许可声明。
                const preludeCode = (await transformWithEsbuild(
                    compatibilityPrelude,
                    'userscript-compatibility-prelude.js',
                    {target: 'es2018', minifyWhitespace: true, minifyIdentifiers: true, minifySyntax: false},
                )).code;
                const bootstrap = [
                    `${compatibilityPreludeStart}\n${preludeCode}\n${compatibilityPreludeEnd}`,
                    `globalThis.__FLUENTREAD_ICON_DATA__=${JSON.stringify(iconMetaUrl)};`,
                    `globalThis.__fluentReadUserscriptCssCompressed=${JSON.stringify(compressedPageCss)};`,
                    `globalThis.__fluentReadUserscriptOptionsCssCompressed=${JSON.stringify(compressedOptionsCss)};`,
                ].join('\n');
                // 入口内部的幂等标记只能在整个 IIFE 顶层求值后生效。脚本管理器若对同一
                // 文档再次注入，必须在最外层跳过整个 bundle，否则内联模块会重复创建
                // 配置 store、watch 和 preparation barrier，即使 bootstrap 最后选择返回。
                entry.code = wrapUserscriptEntry(
                    entry.code,
                    bootstrap,
                    bundledLibraryNotices(entry.moduleIds),
                );

                entry.code = entry.code.replace(/[\uFFFE\uFFFF]/gu, (character) => {
                    const codePoint = character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0');
                    return `\\u${codePoint}`;
                });

                const leakedGlobals = findFreeBrowserGlobals(entry.code, resolve(root, '.output/userscript/fluent-read.user.js'));
                if (leakedGlobals.length > 0) {
                    throw new Error(`Userscript bundle contains unresolved extension globals: ${leakedGlobals.join(', ')}`);
                }

                if (findDexieGlobalRegistration(entry.code)) {
                    throw new Error(
                        'Userscript bundle registers globalThis[Symbol.for("Dexie")]; import dexie through userscript/dexie.ts '
                        + 'so a host page carrying another Dexie version cannot abort the script (issue #524)',
                    );
                }

                if (typeof this?.emitFile === 'function') {
                    this.emitFile({
                        type: 'asset',
                        fileName: 'fluent-read.meta.js',
                        source: metadata,
                    });
                }
            },
        },
        writeBundle(_options, bundle) {
            const files = Object.values(bundle).map((item) => item.fileName).sort();
            const expected = ['fluent-read.meta.js', 'fluent-read.user.js'];
            if (JSON.stringify(files) !== JSON.stringify(expected)) {
                throw new Error(`Userscript build emitted unexpected files: ${files.join(', ')}`);
            }
        },
    };
}

/** 将 WXT 内容脚本声明展开为普通对象，使同一入口可在 userscript 单页 runtime 中复用。 */
function unwrapWxtEntrypoints(): Plugin {
    const contentId = normalizePath(resolve(root, 'entrypoints/content.ts'));
    return {
        name: 'unwrap-wxt-entrypoints',
        enforce: 'pre',
        transform(code, id) {
            if (normalizePath(id) !== contentId) return null;
            return code.replace(/\bdefineContentScript\s*\(/gu, '((definition) => definition)(');
        },
    };
}

/** 统一独立版复用自有非流式 OpenAI provider 入口，减少运行库体积。 */
export function createStandaloneOpenAITransportPlugin(): Plugin {
    const original = resolve(root, 'src/providers/translation/ai-sdk/openai-compatible');
    return {
        name: 'standalone-openai-transport',
        enforce: 'pre',
        resolveId(source, importer) {
            const target = source.startsWith('@/') ? resolve(root, source.slice(2))
                : source.startsWith('.') && importer ? resolve(dirname(importer.split('?')[0]), source) : source;
            return target === original || target === `${original}.ts`
                ? resolve(root, 'userscript/openaiCompatible.ts') : null;
        },
    };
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
        createDeepLXRuntimeBuildPlugin(root),
        francRuntimeBuildPlugin(),
        unwrapWxtEntrypoints(),
        createUserscriptCatalogCompressionPlugin(),
        createUserscriptCharacterDataCompressionPlugin(root, true, true),
        createUserscriptFrancDataCompressionPlugin(root, true, true, true),
        createUserscriptTldtsDataCompressionPlugin(root, true, true, true),
        createUserscriptAboutImagesCompressionPlugin(root, true, true),
        createUserscriptServiceBrandIconsCompressionPlugin(root, true, true),
        injectUserscriptBrowserShim(),
        vue(),
        splitUserscriptCss(),
        bundleUserscriptCss(),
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
