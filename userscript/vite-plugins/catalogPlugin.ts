/**
 * @file userscript/vite-plugins/catalogPlugin.ts
 * 文件职责：封装独立油猴脚本的站点规则与中文界面词典惰性压缩插件、OpenAI 轻量传输替换插件及 WXT 入口展开插件。
 * 主要内容：提供稳定排序 JSON 序列化、pako/Zopfli 最优压缩选择、惰性 Proxy 虚拟模块替换与入口转换，仅依赖 `vite-userscript`。
 * 模块边界：纯构建期插件工厂，不包含运行时业务逻辑，也不修改扩展或 Zotero 构建。
 */
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {dirname, resolve} from 'node:path';
import {normalizePath, type Plugin} from 'vite-userscript';
import {cacheUserscriptBuildGzip} from '../buildCompressionCache';
import {encodeUserscriptDataCompact} from '../buildDataEncoding';
import {gzipLargeStandaloneUserscriptData, gzipUserscriptBuildData} from '../buildGzip';
import {packKeyColumn} from '../languageData';

// 界面词典只按 key 查询，稳定排序把相似 key 聚在一起，提高静态 JSON 压缩率；数组顺序保持原样。
export function serializeUiMessages(value: unknown): string {
    return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
        ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item);
}

/** 独立版消息优先比较现有紧凑 gzip，再选择经构建 worker 校验的较小结果。 */
export async function gzipStandaloneUiMessagesForRoot(
    root: string,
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

/** 只压缩站点规则与中文文案数据；产品逻辑仍留在可审查的 userscript 主文件中，并惰性解压避免每张网页同步执行 pako.inflate。 */
export function createUserscriptCatalogCompressionPluginForRoot(
    root: string,
    defaultMessageColumns: readonly [readonly string[], unknown],
    compressStandalone = gzipLargeStandaloneUserscriptData,
): Plugin {
    const projectRoot = `${normalizePath(root)}/`;
    const siteCatalogDir = resolve(root, 'src/core/site-adaptation/catalog');
    const siteCatalogFiles = new Set(['established.json', 'websites.json', 'profiles.json']
        .map((name) => resolve(siteCatalogDir, name)));
    const compressedCatalogPrefix = '\0fluentread-userscript-site-catalog:';
    const workspaceI18nPackDirs = new Map<string, string>([
        ['site-rules-workspace', resolve(root, 'src/core/i18n/messages/site-rules-workspace')],
        ['glossary-workspace', resolve(root, 'src/core/i18n/messages/glossary-workspace')],
    ]);
    const workspaceI18nFileToPack = new Map<string, {pack: string; locale: string}>();
    for (const [pack, dir] of workspaceI18nPackDirs) {
        if (!fs.existsSync(dir)) continue;
        for (const entry of fs.readdirSync(dir)) {
            if (!entry.endsWith('.json')) continue;
            workspaceI18nFileToPack.set(resolve(dir, entry), {pack, locale: entry.slice(0, -'.json'.length)});
        }
    }
    const workspaceI18nPackPrefix = '\0fluentread-userscript-i18n-pack:';
    const workspaceI18nLocalePrefix = '\0fluentread-userscript-i18n-locale:';
    const externalChineseMessagesId = '\0fluentread-userscript-zh-cn.js';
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
            if (source === './messages/zh-CN'
                && importer?.split('?')[0] === resolve(root, 'src/core/i18n/index.ts')) return externalChineseMessagesId;
            if (source.startsWith(workspaceI18nPackPrefix)) return source;
            if (!importer || !source.endsWith('.json')) return null;
            const sourcePath = resolve(dirname(importer.split('?')[0]), source);
            // 以 .js 结尾，避免 Vite 的 JSON 插件再次尝试解析虚拟模块源码。
            if (siteCatalogFiles.has(sourcePath)) return `${compressedCatalogPrefix}${sourcePath}.js`;
            const workspaceI18n = workspaceI18nFileToPack.get(sourcePath);
            if (workspaceI18n) return `${workspaceI18nLocalePrefix}${workspaceI18n.pack}/${workspaceI18n.locale}.js`;
            return null;
        },
        load(id) {
            if (id === externalChineseMessagesId) {
                const contents = serializeUiMessages([packKeyColumn(defaultMessageColumns[0]), defaultMessageColumns[1]]);
                const input = Buffer.from(contents);
                const emit = (compressedBytes: Buffer) => {
                    const compressed = encodeUserscriptDataCompact(compressedBytes);
                    return [
                        `/* Non-code Chinese UI messages; sha256 ${createHash('sha256').update(contents).digest('hex')}. */`,
                        "import {inflateWithPako} from '@/userscript/pakoRuntime';",
                        "import {decodeUserscriptData} from '@/userscript/dataEncoding';",
                        "import {registerDefaultMessageKeysLoader, restoreDefaultMessageColumns} from '@/userscript/defaultMessageData';",
                        'let cached;',
                        `function load() { return cached ?? (cached = restoreDefaultMessageColumns(JSON.parse(inflateWithPako(decodeUserscriptData(${JSON.stringify(compressed)}))))); }`,
                        'registerDefaultMessageKeysLoader(load);',
                        `export const zhCNMessages = ${buildLazyProxy('{}', 'load')};`,
                    ].join('\n');
                };
                return gzipStandaloneUiMessagesForRoot(root, input, compressStandalone).then(emit);
            }
            if (id.startsWith(workspaceI18nLocalePrefix)) {
                const rel = id.slice(workspaceI18nLocalePrefix.length, -'.js'.length);
                const slash = rel.indexOf('/');
                const pack = rel.slice(0, slash);
                const locale = rel.slice(slash + 1);
                const packVirtualId = `${workspaceI18nPackPrefix}${pack}.js`;
                return [
                    `import {loadPack} from ${JSON.stringify(packVirtualId)};`,
                    `const load = () => loadPack()[${JSON.stringify(locale)}];`,
                    `export default ${buildLazyProxy('{}', 'load')};`,
                ].join('\n');
            }
            if (id.startsWith(workspaceI18nPackPrefix)) {
                const pack = id.slice(workspaceI18nPackPrefix.length, -'.js'.length);
                const dir = workspaceI18nPackDirs.get(pack);
                if (!dir) throw new Error(`Unexpected userscript workspace i18n pack: ${pack}`);
                const entries = fs.readdirSync(dir)
                    .filter((name) => name.endsWith('.json'))
                    .sort()
                    .map((name) => [name.slice(0, -'.json'.length), JSON.parse(fs.readFileSync(resolve(dir, name), 'utf8'))]);
                const contents = serializeUiMessages(Object.fromEntries(entries));
                const data = Buffer.from(contents);
                const digest = createHash('sha256').update(contents).digest('hex');
                const emit = (bytes: Uint8Array) => {
                    const compressed = encodeUserscriptDataCompact(bytes);
                    return [
                        `/* Non-code workspace i18n pack (${pack}); sha256 ${digest}. */`,
                        "import {inflateWithPako} from '@/userscript/pakoRuntime';",
                        "import {decodeUserscriptData} from '@/userscript/dataEncoding';",
                        'let cached;',
                        `export function loadPack() { return cached ?? (cached = JSON.parse(inflateWithPako(decodeUserscriptData(${JSON.stringify(compressed)})))); }`,
                    ].join('\n');
                };
                if (compressStandalone === gzipLargeStandaloneUserscriptData) {
                    return cacheUserscriptBuildGzip(data, root, async raw => {
                        const baseline = gzipUserscriptBuildData(raw, undefined, true);
                        const candidate = await compressStandalone(raw, root, 0);
                        return candidate.byteLength < baseline.byteLength ? candidate : baseline;
                    }, 'standalone-workspace-i18n-pako-vs-zopfli-v1').then(emit);
                }
                const baseline = gzipUserscriptBuildData(data, undefined, true);
                return compressStandalone(data, root, 0)
                    .then(candidate => emit(candidate.byteLength < baseline.byteLength ? candidate : baseline));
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

/** 将 WXT 内容脚本声明展开为普通对象，使同一入口可在 userscript 单页 runtime 中复用。 */
export function createUnwrapWxtEntrypointsPlugin(root: string): Plugin {
    const entrypoints = new Set([
        resolve(root, 'entrypoints/content.ts'),
    ]);
    return {
        name: 'unwrap-wxt-entrypoints',
        enforce: 'pre',
        transform(code, id) {
            if (!entrypoints.has(id)) return null;
            return code.replace(/\bdefineContentScript\s*\(/gu, '((definition) => definition)(');
        },
    };
}

/** 统一独立版复用自有非流式 OpenAI provider 入口，减少运行库体积。 */
export function createStandaloneOpenAITransportPluginForRoot(root: string): Plugin {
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
