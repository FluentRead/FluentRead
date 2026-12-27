/**
 * @file userscript/vite-plugins/cssBundlePlugin.ts
 * 文件职责：实现油猴独立版两层 CSS（Page Core 与惰性 Options）的分流压缩、单文件入口封装与产物完整性门禁。
 * 主要内容：按模块路径区分 page/options CSS 层级，使用 `vite-userscript` 内置 esbuild 压缩并合成最终 `fluent-read.user.js` 与 `fluent-read.meta.js`。
 * 模块边界：仅使用 `vite-userscript` API，严禁混入根目录 Vite 8 导入；不修改扩展构建。
 */
import {resolve} from 'node:path';
import {normalizePath, transformWithEsbuild, type Plugin} from 'vite-userscript';
import {encodeUserscriptDataCompact} from '../buildDataEncoding';
import {gzipStandaloneUserscriptDataBest} from '../buildGzip';
import {findFreeBrowserGlobals} from './browserShimPlugin';
import {
    compatibilityPrelude,
    compatibilityPreludeEnd,
    compatibilityPreludeStart,
    findDexieGlobalRegistration,
} from './notices';

/**
 * 构建期两层 CSS 分类：
 * - 'options'：Element Plus、Options/设置中心、词汇表/术语库/模型用量与预览字体/扩展皮肤样式，仅打开完整设置时惰性解压。
 * - 'page'：悬浮球、划词卡片、快捷面板（QuickPanel.vue）、进度面板、分享卡片与基础 Design Tokens，保持轻量首屏。
 */
export function classifyUserscriptCssTier(id: string, root: string): 'page' | 'options' {
    const projectRoot = `${normalizePath(root)}/`;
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
        || rel === 'src/ui/styles/bilingual-sentence-highlight-preview.css'
        || rel.startsWith('src/ui/styles/interface-skins/')
        || /^src\/ui\/components\/(?:UiSelect|GlossaryLibrarySelect|FeatureEnableCard|UiLanguageSelector|UiLanguageOnboarding|CustomHotkeyInput|TranslationLoadingPreview)\.vue$/u.test(rel)
    ) {
        return 'options';
    }
    return 'page';
}

function isBundledCssRequest(id: string): boolean {
    if (!id.includes('.css') && !(id.includes('.vue?') && id.includes('type=style'))) return false;
    const [cleanId, query = ''] = id.split('?', 2);
    if (!query) return cleanId.endsWith('.css');
    const params = new URLSearchParams(query);
    if (params.has('inline') || params.has('raw') || params.has('url')) return false;
    return cleanId.endsWith('.css') || (cleanId.endsWith('.vue') && params.get('type') === 'style');
}

export interface UserscriptCssBundleOptions {
    root: string;
    metadata: string;
    iconMetaUrl: string;
    wrapUserscriptEntry: (entryCode: string, bootstrapCode: string, thirdPartyNotices?: string) => string;
    bundledLibraryNotices: (moduleIds: readonly string[]) => string;
}

/** 创建成对的 CSS 分流与入口封装插件，共享单次构建的 Options CSS 捕获表。 */
export function createUserscriptCssPlugins(options: UserscriptCssBundleOptions): [Plugin, Plugin] {
    const {root, metadata, iconMetaUrl, wrapUserscriptEntry, bundledLibraryNotices} = options;
    const capturedOptionsCssByModule = new Map<string, string>();

    const splitUserscriptCss: Plugin = {
        name: 'split-userscript-css',
        buildStart() {
            capturedOptionsCssByModule.clear();
        },
        transform(code, id) {
            if (!isBundledCssRequest(id) || classifyUserscriptCssTier(id, root) !== 'options') return null;
            capturedOptionsCssByModule.set(id, code);
            return {code: '', map: null};
        },
    };

    const bundleUserscriptCss: Plugin = {
        name: 'bundle-userscript-css',
        enforce: 'post',
        transform: {
            order: 'pre',
            handler(code, id) {
                // page.css 使用 ?inline 进入 JS，必须在 Vite CSS 转换前排除不可达的扩展来源提示。
                if (!id.includes('page.css')) return null;
                if (normalizePath(id.split('?', 1)[0]) !== normalizePath(resolve(root, 'src/app/content/page.css'))) return null;
                const withoutCorrectionBadge = code.replace(/\.fluent-read-bilingual-content\[data-fr-personal-correction="true"\]::after\s*\{[^}]*\}/gu, '');
                return withoutCorrectionBadge === code ? null : {code: withoutCorrectionBadge, map: null};
            },
        },
        generateBundle: {
            order: 'post',
            async handler(_outputOptions, bundle) {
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

                const cssEntries = Object.entries(bundle)
                    .filter(([, item]) => item.type === 'asset' && item.fileName.endsWith('.css'))
                    .sort(([, a], [, b]) => {
                        const nameA = a.type === 'asset' ? a.fileName : '';
                        const nameB = b.type === 'asset' ? b.fileName : '';
                        return nameA < nameB ? -1 : nameA > nameB ? 1 : 0;
                    });
                const pageCss = cssEntries.map(([, item]) => String(item.type === 'asset' ? item.source : '')).join('\n');
                cssEntries.forEach(([fileName]) => delete bundle[fileName]);

                // 按 Rollup 确定的 entry.moduleIds 拓扑顺序拼接，避免 async transform() 完成顺序波动导致 CSS 层叠和 Zopfli 缓存抖动。
                const seenModuleIds = new Set<string>();
                const rawOptionsCss = entry.moduleIds
                    .filter((id) => {
                        if (seenModuleIds.has(id)) return false;
                        seenModuleIds.add(id);
                        return capturedOptionsCssByModule.has(id);
                    })
                    .map((id) => capturedOptionsCssByModule.get(id)!.replace(/@charset\s+["'][^"']+["'];?/giu, ''))
                    .filter((css) => css.trim().length > 0)
                    .join('\n');

                const [pageCssBytes, optionsCssBytes] = await Promise.all([
                    gzipStandaloneUserscriptDataBest(Buffer.from(pageCss, 'utf8'), root, {
                        minimumSize: 65_536,
                        variant: 'standalone-pako-vs-zopfli-v1',
                    }),
                    rawOptionsCss
                        ? transformWithEsbuild(
                            rawOptionsCss,
                            'userscript-options.css',
                            {loader: 'css', minify: true},
                        ).then(({code: minifiedOptionsCss}) => gzipStandaloneUserscriptDataBest(
                            Buffer.from(minifiedOptionsCss, 'utf8'),
                            root,
                            {minimumSize: 65_536, variant: 'standalone-pako-vs-zopfli-v1'},
                        ))
                        : Promise.resolve<Buffer | undefined>(undefined),
                ]);
                const compressedPageCss = encodeUserscriptDataCompact(pageCssBytes);
                const compressedOptionsCss = optionsCssBytes ? encodeUserscriptDataCompact(optionsCssBytes) : '';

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

                const leakedGlobals = findFreeBrowserGlobals(entry.code, resolve(root, '.output/userscript/fluent-read.user.js'), root);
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
        writeBundle(_outputOptions, bundle) {
            const files = Object.values(bundle).map((item) => item.fileName).sort();
            const expected = ['fluent-read.meta.js', 'fluent-read.user.js'];
            if (JSON.stringify(files) !== JSON.stringify(expected)) {
                throw new Error(`Userscript build emitted unexpected files: ${files.join(', ')}`);
            }
        },
    };

    return [splitUserscriptCss, bundleUserscriptCss];
}
