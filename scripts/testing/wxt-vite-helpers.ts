/**
 * @file scripts/testing/wxt-vite-helpers.ts
 * 文件职责：封装 WXT 各入口组的 Vite/Rolldown 构建插件注入、按组插件裁剪、原生 transform 过滤与分块策略。
 * 主要内容：
 * - 提供非后台远程配置存储、未使用 @ai-sdk/gateway 桩、受限子 frame 正文提取/站点规则替代及按入口裁剪中文目录插件；
 * - 提供按入口组裁剪无关 Vite 插件与挂接 Rolldown 原生 transform 过滤器的优化钩子；
 * - 提供模块 Worker 分组与扩展 UI 页面共享 chunk 拆分函数。
 * 模块边界：纯构建期 Vite/Rolldown 配置变换函数，不涉及浏览器清单、归档压缩或运行时状态。
 */
import fs from 'node:fs';
import {basename, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import vue from '@vitejs/plugin-vue';
import type {Entrypoint, EntrypointGroup} from 'wxt';
import type {InlineConfig} from 'vite';
import {scopedChineseCatalogBuildPlugin} from '../i18n/scopedChineseCatalogPlugin';

const PROJECT_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

const SUBFRAME_CONTENT_SCRIPT_NAMES = new Set(['youtubeEmbed', 'videoSubtitleFrame', 'supportedFrame', 'neteaseMailFrame']);
export const SHARED_CONTENT_SCRIPT_NAMES: ReadonlySet<string> = new Set([
    'content',
    'supportedFrame',
    'neteaseMailFrame',
    'videoSubtitleFrame',
]);
const SHADOW_UI_CONTENT_SCRIPT_NAMES = new Set(['content', 'neteaseMailFrame']);
const VIRTUAL_ISOLATED_CS_PREFIX = '\0virtual:wxt-content-script-isolated-world-entrypoint?';
const CONTENT_PRELOAD_HELPER_ID = '\0vite/preload-helper.js';
const UNPREFIXED_CONTENT_PRELOAD_HELPER_ID = 'vite/preload-helper.js';
const CONTENT_SAFE_PRELOAD_HELPER_CODE = 'export const __vitePreload = (baseModule) => baseModule();\n';
const WXT_SHADOW_ROOT_MODULE = /[\\/]wxt[\\/]dist[\\/]utils[\\/]content-script-ui[\\/]shadow-root\.mjs$/u;
const WXT_CUSTOM_EVENTS_MODULE = /[\\/]wxt[\\/]dist[\\/]utils[\\/]internal[\\/]custom-events\.mjs$/u;
const WXT_CONTENT_SCRIPT_CONTEXT_MODULE = /[\\/]wxt[\\/]dist[\\/]utils[\\/]content-script-context\.mjs$/u;
const WXT_LOCATION_WATCHER_MODULE = /[\\/]wxt[\\/]dist[\\/]utils[\\/]internal[\\/]location-watcher\.mjs$/u;
const SUBFRAME_CATALOG_HOSTS: Readonly<Record<string, readonly string[]>> = {
    neteaseMailFrame: ['mail.163.com', 'mail.126.com', 'mail.yeah.net'],
    supportedFrame: ['hf.space', 'disqus.com', 'www.kaggleusercontent.com', 'mail.qq.com', 'courses.edx.org', 'www.youtube.com'],
};
const BRIDGE_OR_WORKLET_NAMES = new Set([
    'bilibiliCaptionBridge',
    'shadowBridge',
    'xVideoBridge',
    'youtubeBridge',
    'youtubeEmbedBridge',
    'videoPcmWorklet',
]);

function isAllBridgesOrWorklet(entrypoints: readonly {name?: string}[]): boolean {
    return entrypoints.length > 0 && entrypoints.every((entrypoint) =>
        typeof entrypoint.name === 'string' && BRIDGE_OR_WORKLET_NAMES.has(entrypoint.name));
}

const NON_CONTENT_SCRIPT_PLUGIN_NAMES = new Set([
    'fluentread-shared-onnx',
    'fluentread-kokoro-transformers',
    'fluentread-transformers-v3-slim',
    'fluentread-kokoro-phonemizer',
    'fluentread-fontkit-slim',
    'fluentread-pdfjs-modern',
    'fluentread-pdflib-standard-fonts-slim',
    'fluentread-pdflib-pako-dedup',
    'fluentread-disabled-fluentread-cloud-runtime-stub',
    'wllama-static-extension-worker',
    'fluentread-pinned-pdfjs-bidi',
    'fluentread-dictionary-script-wasm',
    'fluentread-deeplx-runtime-fetch',
    'fluentread-non-firefox-thunderbird-stub',
    'fluentread-tldts-no-inline',
]);

const BACKGROUND_UNUSED_PLUGIN_NAMES = new Set([
    'fluentread-shared-onnx',
    'fluentread-kokoro-transformers',
    'fluentread-transformers-v3-slim',
    'fluentread-kokoro-phonemizer',
    'fluentread-fontkit-slim',
    'fluentread-pdfjs-modern',
    'fluentread-pdflib-standard-fonts-slim',
    'wllama-static-extension-worker',
    'fluentread-pinned-pdfjs-bidi',
    'fluentread-entities-slim',
]);

const YOUTUBE_EMBED_UNUSED_PLUGIN_NAMES = new Set([
    'fluentread-extension-csp-vendor',
    'fluentread-entities-slim',
    'fluentread-tldts-no-inline',
    'fluentread-subframe-site-rules',
    'fluentread-subframe-page-context',
    'fluentread-scoped-chinese-catalog',
    'fluentread-remote-config-storage',
]);

type RolldownIdFilter = {
    id?: RegExp | {include?: RegExp[]; exclude?: RegExp[]};
};

type RolldownTransformFilter = RolldownIdFilter & {
    code?: RegExp;
};

type RolldownHookFilters = {
    resolveId?: RolldownIdFilter;
    load?: RolldownIdFilter;
    transform?: RolldownTransformFilter;
};

const ROLLDOWN_HOOK_FILTERS: Readonly<Record<string, RolldownHookFilters>> = {
    unimport: {
        transform: {
            id: {
                include: [/\.[jt]sx?$/, /\.vue(?:\?vue.*)?$/],
                exclude: [/[\\/]node_modules[\\/]/, /[\\/]\.git[\\/]/, /[\\/]src[\\/](?:core|shared)[\\/]/],
            },
            code: /\b(?:ContentScriptContext|InvalidMatchPattern|MatchPattern|browser|createIframeUi|createIntegratedUi|createShadowRootUi|defineAppConfig|defineBackground|defineContentScript|defineUnlistedScript|defineWxtPlugin|fakeBrowser|getAppConfig|injectScript|storage|useAppConfig)\b/,
        },
    },
    'fluentread-extension-csp-vendor': {
        load: {id: /pdfjs-dist[\\/](?:legacy[\\/])?build[\\/]pdf\.worker\.min\.mjs\?.*url/},
        transform: {
            id: /(?:^|[\\/])(?:jszip[\\/]dist[\\/]jszip\.min\.js|pdfjs-dist[\\/]legacy[\\/]build[\\/]pdf\.mjs|@pdf-lib[\\/]fontkit[\\/]dist[\\/]fontkit\.es\.js|lodash-es[\\/]_root\.js|@vue[\\/]runtime-dom[\\/]dist[\\/]runtime-dom\.esm-bundler\.js)$/,
        },
    },
    'fluentread-fontkit-slim': {transform: {id: /(?:^|[\\/])@pdf-lib[\\/]fontkit[\\/]dist[\\/]fontkit\.es\.js$/}},
    'fluentread-defuddle-entity-decoder': {transform: {id: /(?:^|[\\/])defuddle[\\/]dist[\\/]index\.js$/}},
    'fluentread-deferred-franc-models': {transform: {id: /(?:^|[\\/])franc-min[\\/]index\.js$/}},
    'wllama-static-extension-worker': {transform: {id: /@wllama[\\/]wllama[\\/]esm[\\/]index\.js$/}},
    'fluentread-dictionary-script-wasm': {
        transform: {id: /(?:quickjs-wasmfile-release-sync[\\/]dist[\\/](?:emscripten-module\.browser|index)\.mjs|quickjs-emscripten-core[\\/]dist[\\/]index\.mjs)$/},
    },
    'fluentread-worker-preload': {
        resolveId: {id: /^(?:\0)?vite\/preload-helper\.js$/},
        load: {id: /^(?:\0)?vite\/preload-helper\.js$/},
    },
    'fluentread-deeplx-runtime-fetch': {
        resolveId: {id: /^(?:x-fetch|\.\/random\.js|node-fetch-native\/proxy)$/},
    },
    'fluentread-pinned-pdfjs-bidi': {
        resolveId: {id: /^virtual:fluentread-pdfjs-bidi$/},
        load: {id: /^\0virtual:fluentread-pdfjs-bidi$/},
    },
    'fluentread-pdfjs-modern': {
        resolveId: {id: /^pdfjs-dist\/legacy\/build\/pdf(?:\.worker\.min)?\.mjs(?:\?url)?$/},
        load: {id: /^\0fluentread-pdfjs-modern-facade$/},
    },
    'fluentread-pdflib-standard-fonts-slim': {
        resolveId: {id: /(?:^\.\/Font(?:\.js)?$|[\\/]@pdf-lib[\\/]standard-fonts[\\/]es[\\/]Font\.js$)/},
        load: {id: /^\0fluentread-pdflib-standard-fonts-slim$/},
    },
    'fluentread-pdflib-pako-dedup': {
        resolveId: {id: /^(?:pako|jszip|lie|readable-stream|stream|setimmediate|package\.json)$/},
        load: {id: /^\0fluentread-jszip-(?:lie|empty|pkg)-stub$/},
    },
    'fluentread-entities-slim': {
        resolveId: {id: /^entities(?:\/lib\/(?:esm\/)?(?:decode|escape)\.js)?$/},
        load: {id: /^\0fluentread-entities-slim:entry$/},
    },
    'fluentread-shared-onnx': {
        resolveId: {id: /^onnxruntime-(?:web(?:\/webgpu)?|common)$/},
    },
    'fluentread-kokoro-transformers': {
        resolveId: {id: /^(?:@huggingface\/transformers(?:-kokoro)?|\.\.\/(?:generation\/(?:logits_process|configuration_utils|stopping_criteria|logits_sampler)|cache_utils)\.js|node:(?:fs|path|url|stream(?:\/promises)?)|onnxruntime-node|@huggingface\/jinja)$/},
        load: {id: /^\0fluentread-kokoro-(?:transformers-runtime|stub:)/},
    },
    'fluentread-transformers-v3-slim': {
        // Note: any future relative `./index.js` import inside `@huggingface/transformers-kokoro/src/pipelines/` would require extending this filter.
        resolveId: {id: /(?:^(?:@huggingface\/transformers|node:(?:fs|path|url|stream(?:\/promises)?)|onnxruntime-node|sharp|@huggingface\/jinja)|(?:^|[\\/])(?:(?:models[\\/])?(?:models|registry|tokenizers|processors|image_processors|feature_extractors)|pipelines[\\/]index|(?:utils[\\/])?image)\.js(?:\?.*)?$)/},
        load: {id: /(?:^\0fluentread-transformers-v[34]-slim:|[\\/]backends[\\/]onnx\.js$)/},
    },
    'fluentread-kokoro-phonemizer': {
        resolveId: {id: /^phonemizer$/},
        load: {id: /^\0fluentread-kokoro-phonemizer$/},
    },
    'fluentread-disabled-fluentread-cloud-runtime-stub': {
        resolveId: {id: /(?:[\\/]src[\\/](?:app[\\/]background[\\/]fluentReadCloudRuntime|core[\\/]i18n[\\/]messages[\\/]fluentreadCloud)(?:\.ts)?$|^\.\/fluentReadCloudRuntime(?:\.ts)?$|^\.\.?[\\/]fluentreadCloud(?:\.ts)?$|(?:^|[\\/])FluentReadCloudSync\.vue$)/},
        load: {id: /^\0fluentread-disabled-fluentread-cloud-(?:runtime|ui|messages)-stub$/},
    },
    'fluentread-extension-bg-bridge-producer': {
        resolveId: {id: /^\0fluentread-bg-bridge:/},
        load: {id: /^\0fluentread-bg-bridge:/},
    },
    'fluentread-extension-bg-bridge-consumer': {
        resolveId: {id: /^(?:tldts|dexie|saxes)$/},
    },
    'fluentread-non-firefox-thunderbird-stub': {
        resolveId: {id: /(?:thunderbirdMessageRuntime|thunderbirdPopup)(?:\.ts)?(?:\?.*)?$/},
        load: {id: /^\0fluentread-thunderbird-(?:runtime|popup-messages)-stub$/},
    },
    'fluentread-popup-craft-skin-split': {
        resolveId: {id: /\?skin=/},
        load: {id: /^\0fluentread-popup-craft-skin:.*\.css$/},
    },
    'fluentread-safari-about-images-stub': {
        resolveId: {id: /(?:[\\/]src[\\/]app[\\/]options[\\/]aboutImages(?:\.ts)?$|^\.\.?[\\/]aboutImages(?:\.ts)?$)/},
        load: {id: /^\0fluentread-safari-about-images-stub$/},
    },
    'fluentread-compact-chinese-catalog': {
        resolveId: {id: /(?:[\\/]src[\\/]core[\\/]i18n[\\/]messages[\\/]zh-CN(?:\.ts)?$|^\.\/messages\/zh-CN(?:\.ts)?$|^\0fluentread-(?:compact|popup)-zh-cn$)/},
        load: {id: /^\0fluentread-(?:compact|popup|deferred)-zh-cn$/},
        transform: {id: /[\\/]entrypoints[\\/](?:popup|options|sidepanel|document|selection|offscreen)[\\/]main\.ts$/},
    },
    'fluentread-scoped-chinese-catalog': {
        resolveId: {id: /(?:[\\/]src[\\/]core[\\/]i18n[\\/]messages[\\/]zh-CN(?:\.ts)?$|^\.\/messages\/zh-CN(?:\.ts)?$)/},
        load: {id: /^\0fluentread-scoped-zh-cn$/},
    },
    'fluentread-remote-config-storage': {
        resolveId: {id: /\/src\/platform\/storage\/configStorageRuntime(?:\.ts)?$/},
    },
    'fluentread-subframe-site-rules': {
        resolveId: {id: /(?:[\\/]src[\\/]core[\\/]site-rules[\\/]domain(?:\.ts)?$|^\.\.\/site-rules\/domain(?:\.ts)?$)/},
    },
    'fluentread-subframe-page-context': {
        resolveId: {id: /(?:[\\/]src[\\/]services[\\/]translation[\\/]context[\\/]readableExtractor(?:\.ts)?$|^\.\/readableExtractor(?:\.ts)?$)/},
    },
    'fluentread-subframe-site-catalog': {
        resolveId: {id: /(?:established|websites|profiles)\.json$/},
        load: {id: /^\0fluentread-subframe-site-catalog:/},
    },
    'fluentread-shared-content-scripts': {
        resolveId: {id: /^(?:\0)?(?:vite\/preload-helper\.js|fluentread-shared-entry:)/},
        load: {id: /^(?:\0)?(?:vite\/preload-helper\.js|fluentread-shared-entry:)/},
        transform: {id: /(?:^\0virtual:wxt-content-script-isolated-world-entrypoint\?|[\\/]src[\\/]services[\\/]config[\\/]store\.ts|[\\/]wxt[\\/]dist[\\/]utils[\\/](?:content-script-ui[\\/]shadow-root|internal[\\/]custom-events|content-script-context|internal[\\/]location-watcher)\.mjs)/},
    },
};

/**
 * 标准发行构建默认关闭 FluentRead 云同步（除非显式配置 VITE_FLUENTREAD_CLOUD_ENABLED=true/1），
 * 在关闭构建中将后台 fluentReadCloudRuntime、设置页 FluentReadCloudSync.vue 与八语言 fluentreadCloud 文案目录
 * 替换为零依赖空桩，避免把未启用的云同步逻辑、UI 样式与 80 KiB 八语言文案打入默认商店产物。
 */
export function disabledFluentReadCloudRuntimeStubBuildPlugin() {
    const runtimePattern = /[\\/]src[\\/]app[\\/]background[\\/]fluentReadCloudRuntime(?:\.ts)?$/u;
    const uiPattern = /[\\/]src[\\/]features[\\/]settings[\\/]ui[\\/]FluentReadCloudSync\.vue$/u;
    const messagesPattern = /[\\/]src[\\/]core[\\/]i18n[\\/]messages[\\/]fluentreadCloud(?:\.ts)?$/u;
    const virtualRuntimeId = '\0fluentread-disabled-fluentread-cloud-runtime-stub';
    const virtualUiId = '\0fluentread-disabled-fluentread-cloud-ui-stub';
    const virtualMessagesId = '\0fluentread-disabled-fluentread-cloud-messages-stub';
    const matchTarget = (candidate: string): string | null => {
        if (runtimePattern.test(candidate)) return virtualRuntimeId;
        if (uiPattern.test(candidate)) return virtualUiId;
        if (messagesPattern.test(candidate)) return virtualMessagesId;
        return null;
    };
    return {
        name: 'fluentread-disabled-fluentread-cloud-runtime-stub',
        enforce: 'pre' as const,
        resolveId(source: string, importer?: string) {
            const cleanSource = source.split('?', 1)[0] ?? source;
            const direct = matchTarget(cleanSource);
            if (direct) return direct;
            if (cleanSource.startsWith('.') && importer && !importer.startsWith('\0')) {
                const cleanImporter = importer.split('?', 1)[0] ?? importer;
                const resolved = resolve(cleanImporter, '..', cleanSource);
                return matchTarget(resolved);
            }
            return null;
        },
        load(id: string) {
            if (id === virtualRuntimeId) {
                return [
                    'export function createFluentReadCloudRuntime() {',
                    '    return {',
                    '        type: "fluentReadCloudSync",',
                    '        async handle() {',
                    '            return {success: false, code: "UNAVAILABLE", error: "FluentRead 云同步暂未开放。"};',
                    '        },',
                    '    };',
                    '}',
                ].join('\n');
            }
            if (id === virtualUiId) {
                return 'export default { name: "FluentReadCloudSyncDisabledStub", render() { return null; } };\n';
            }
            if (id === virtualMessagesId) {
                return [
                    'export const fluentReadCloudChineseMessages = Object.freeze({});',
                    'export const fluentReadCloudMessages = Object.freeze({});',
                    'export function formatFluentReadCloudMessage(key) { return String(key ?? ""); }',
                ].join('\n');
            }
            return null;
        },
    };
}

/** 内容脚本和扩展 UI 永远通过 runtime 代理读取后台权威配置。通用配置存储运行时同时
 * 装配后台加密 IndexedDB（Dexie、加密与旧存储迁移），这些非后台入口无需解析它们；
 * 只对明确不包含后台的构建组使用纯远程实现，MV2 background page 仍保留数据库端口。
 */
export function remoteConfigStorageBuildPlugin(projectRoot = PROJECT_ROOT) {
    const runtimeModule = /\/src\/platform\/storage\/configStorageRuntime(?:\.ts)?$/u;
    const remoteRuntime = resolve(projectRoot, 'src/platform/storage/remoteConfigStorageRuntime.ts');
    return {
        name: 'fluentread-remote-config-storage',
        enforce: 'pre' as const,
        resolveId(source: string) {
            return runtimeModule.test(source) ? remoteRuntime : null;
        },
    };
}

export function extendRemoteConfigBuildConfig(
    entrypoints: readonly {type: string; name?: string}[],
    viteConfig: {plugins?: unknown[]},
): void {
    const remoteOnlyTypes = new Set(['content-script', 'popup', 'options', 'unlisted-page', 'sidepanel']);
    const isRemoteOrModuleWorker = (entrypoint: {type: string; name?: string}): boolean =>
        remoteOnlyTypes.has(entrypoint.type)
        || (entrypoint.type === 'unlisted-script' && typeof entrypoint.name === 'string' && MODULE_WORKER_NAMES.has(entrypoint.name));
    if (entrypoints.length === 0
        || isAllBridgesOrWorklet(entrypoints)
        || !entrypoints.some((entrypoint) => remoteOnlyTypes.has(entrypoint.type))
        || !entrypoints.every(isRemoteOrModuleWorker)) return;
    viteConfig.plugins = [...(viteConfig.plugins ?? []), remoteConfigStorageBuildPlugin()];
}

/**
 * 扩展最低支持 Chrome/Edge 137、Firefox 140、Safari 26，全部原生支持现代 PDF.js 6 API；
 * 仅在扩展构建期将 pdfjs-dist/legacy/build/* 映射为无损现代 ESM 门面，不做任何源码分段裁剪，由 Rolldown 原生 tree-shake 未导出模块，不影响 Node 单测、Obsidian 与 Zotero。
 */
export function pdfjsModernBuildPlugin(projectRoot = PROJECT_ROOT) {
    const modernMain = resolve(projectRoot, 'node_modules/pdfjs-dist/build/pdf.mjs');
    const modernWorkerUrl = `${resolve(projectRoot, 'node_modules/pdfjs-dist/build/pdf.worker.min.mjs')}?url`;
    const virtualFacadeId = '\0fluentread-pdfjs-modern-facade';
    const modernMainPattern = /[\\/]node_modules[\\/]pdfjs-dist[\\/]build[\\/]pdf\.mjs$/u;
    const globalAttachOnlyPattern = /\{\s*globalThis\._pdfjsTestingUtils\s*=\s*\{[\s\S]*?\};\s*\}\s*globalThis\.pdfjsLib\s*=\s*\{[\s\S]*?\};/u;
    return {
        name: 'fluentread-pdfjs-modern',
        enforce: 'pre' as const,
        resolveId(source: string) {
            if (source === 'pdfjs-dist/legacy/build/pdf.mjs') return virtualFacadeId;
            if (source === 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url') return modernWorkerUrl;
            return null;
        },
        load(id: string) {
            if (id !== virtualFacadeId) return null;
            return `export {GlobalWorkerOptions, OPS, PDFDataRangeTransport, TextLayer, getDocument} from ${JSON.stringify(modernMain)};\n`;
        },
        transform: {
            filter: {id: modernMainPattern},
            handler(code: string, id: string) {
                if (!modernMainPattern.test(id)) return null;
                if (!globalAttachOnlyPattern.test(code)) return null;
                return {code: code.replace(globalAttachOnlyPattern, ''), map: null};
            },
        },
    };
}

/**
 * FluentRead 扩展 PDF 导出始终通过 fontkit 嵌入自有 Unicode 字体，从不调用 pdf-lib 标准 14 字体 AFM 度量表；
 * 仅在扩展构建期剥离 @pdf-lib/standard-fonts/es/Font.js 中 138 KB 预压缩 AFM JSON，保留 FontNames 与 Encoding 契约。
 */
export function pdfLibStandardFontsSlimBuildPlugin() {
    const targetPattern = /[\\/]@pdf-lib[\\/]standard-fonts[\\/]es[\\/]Font\.js$/u;
    const virtualId = '\0fluentread-pdflib-standard-fonts-slim';
    return {
        name: 'fluentread-pdflib-standard-fonts-slim',
        enforce: 'pre' as const,
        resolveId(source: string, importer?: string) {
            if (importer && /[\\/]@pdf-lib[\\/]standard-fonts[\\/]es[\\/]/u.test(importer)
                && (source === './Font' || source === './Font.js')) {
                return virtualId;
            }
            if (targetPattern.test(source)) return virtualId;
            return null;
        },
        load(id: string) {
            if (id !== virtualId) return null;
            return [
                'export var FontNames;',
                '(function (FontNames) {',
                '  FontNames["Courier"] = "Courier";',
                '  FontNames["CourierBold"] = "Courier-Bold";',
                '  FontNames["CourierOblique"] = "Courier-Oblique";',
                '  FontNames["CourierBoldOblique"] = "Courier-BoldOblique";',
                '  FontNames["Helvetica"] = "Helvetica";',
                '  FontNames["HelveticaBold"] = "Helvetica-Bold";',
                '  FontNames["HelveticaOblique"] = "Helvetica-Oblique";',
                '  FontNames["HelveticaBoldOblique"] = "Helvetica-BoldOblique";',
                '  FontNames["TimesRoman"] = "Times-Roman";',
                '  FontNames["TimesRomanBold"] = "Times-Bold";',
                '  FontNames["TimesRomanItalic"] = "Times-Italic";',
                '  FontNames["TimesRomanBoldItalic"] = "Times-BoldItalic";',
                '  FontNames["Symbol"] = "Symbol";',
                '  FontNames["ZapfDingbats"] = "ZapfDingbats";',
                '})(FontNames || (FontNames = {}));',
                'export var Font = {',
                '  load: function (fontName) {',
                '    throw new Error("PDF standard font metrics are excluded from extension builds; embed a Unicode font instead (" + fontName + ").");',
                '  },',
                '};',
            ].join('\n');
        },
    };
}

/**
 * 统一扩展内全部 pako 引用至根目录 pako@2.1.0 ESM 规范实路径（解决 pnpm 符号链接重复与 pdf-lib / @pdf-lib/fontkit / jszip 各自携带 pako@1.0.x 的 4 份重复打包问题）；
 * 将 jszip 改为源码入口 jszip/lib/index.js 并以原生 Promise 与微任务替代 lie / setimmediate / readable-stream，彻底移除 jszip.min.js 内嵌 pako 与 setImmediate 字符串执行路径；
 * 同时剥离 @pdf-lib/upng/UPNG.js 中未使用的 UPNG.encode / quantize 编码路径与对 pako 的导入（pdf-lib 仅调用 UPNG.decode / UPNG.toRGBA8）。
 */
export function pdfLibPakoDedupBuildPlugin(projectRoot = PROJECT_ROOT) {
    const resolveReal = (relativePath: string): string => {
        const candidate = resolve(projectRoot, relativePath);
        try {
            return fs.realpathSync(candidate);
        } catch {
            return candidate;
        }
    };
    const rootPakoEsm = resolveReal('node_modules/pako/dist/pako.esm.mjs');
    const jszipLibEntry = resolveReal('node_modules/jszip/lib/index.js');
    const jszipPackageJsonPath = resolveReal('node_modules/jszip/package.json');
    const jszipVersion = (() => {
        try {
            const parsed = JSON.parse(fs.readFileSync(jszipPackageJsonPath, 'utf8')) as {version?: unknown};
            return typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : '3.10.1';
        } catch {
            return '3.10.1';
        }
    })();
    const jszipLibPattern = /[\\/]jszip[\\/]lib[\\/]/u;
    const pakoSelfPattern = /[\\/]pako[\\/]/u;
    const upngModulePattern = /[\\/]@pdf-lib[\\/]upng[\\/]UPNG\.js$/u;
    const jszipUtilsPattern = /[\\/]jszip[\\/]lib[\\/]utils\.js$/u;
    const jszipNodeUtilsPattern = /[\\/]jszip[\\/]lib[\\/]nodejsUtils\.js$/u;
    const upngPakoImport = "import pako from 'pako';";
    const upngEncodeStart = 'UPNG.encode = function(bufs, w, h, ps, dels, tabs, forbidPlte)';
    const upngDefaultExport = 'export default UPNG;';
    const virtualLieId = '\0fluentread-jszip-lie-stub';
    const virtualEmptyId = '\0fluentread-jszip-empty-stub';
    const virtualPkgId = '\0fluentread-jszip-pkg-stub';
    return {
        name: 'fluentread-pdflib-pako-dedup',
        enforce: 'pre' as const,
        resolveId(source: string, importer?: string) {
            if (source === 'pako' && (!importer || !pakoSelfPattern.test(importer))) {
                return rootPakoEsm;
            }
            if (source === 'jszip') {
                return jszipLibEntry;
            }
            if (importer && jszipLibPattern.test(importer)) {
                if (source === 'lie') return virtualLieId;
                if (source === 'readable-stream' || source === 'stream' || source === 'setimmediate') return virtualEmptyId;
                if (source === 'package.json') return virtualPkgId;
            }
            return null;
        },
        load(id: string) {
            if (id === virtualLieId) return 'export default Promise;\n';
            if (id === virtualEmptyId) return 'export default {};\n';
            if (id === virtualPkgId) return `export default {version: ${JSON.stringify(jszipVersion)}};\n`;
            return null;
        },
        transform: {
            filter: {id: /(?:@pdf-lib[\\/]upng[\\/]UPNG\.js|jszip[\\/]lib[\\/](?:utils|nodejsUtils)\.js)$/u},
            handler(code: string, id: string) {
                if (upngModulePattern.test(id)) {
                    const encodeIndex = code.indexOf(upngEncodeStart);
                    const exportIndex = encodeIndex >= 0 ? code.indexOf(upngDefaultExport, encodeIndex) : -1;
                    if (encodeIndex < 0 || exportIndex < 0 || !code.includes(upngPakoImport)) return null;
                    const stripped = (code.slice(0, encodeIndex) + code.slice(exportIndex))
                        .replace(upngPakoImport, '');
                    return {code: stripped, map: null};
                }
                if (jszipUtilsPattern.test(id)) {
                    if (!code.includes('setImmediate(function () {')) return null;
                    const transformed = code
                        .replace('require("setimmediate");', '')
                        .replace('setImmediate(function () {', 'Promise.resolve().then(function () {');
                    return {code: transformed, map: null};
                }
                if (jszipNodeUtilsPattern.test(id)) {
                    if (!code.includes('isNode : typeof Buffer !== "undefined"')) return null;
                    return {code: code.replace('isNode : typeof Buffer !== "undefined"', 'isNode : false'), map: null};
                }
                return null;
            },
        },
    };
}

/**
 * 受限子 frame 内容脚本（嵌入播放器、受限评论/文档 frame、网易邮箱正文 frame）仅需已清洗的脱离 DOM 文本作为上下文，
 * 不必各自内联 Defuddle + Turndown + MathML-to-LaTeX 正文提取器；顶层网页与扩展页仍保留完整提取器。
 */
export function subframePageContextBuildPlugin(projectRoot = PROJECT_ROOT) {
    const extractorModule = /[\\/]src[\\/]services[\\/]translation[\\/]context[\\/]readableExtractor(?:\.ts)?$/u;
    const browserContextImporter = /[\\/]src[\\/]services[\\/]translation[\\/]context[\\/]browser\.ts$/u;
    const subframeExtractor = resolve(projectRoot, 'src/services/translation/context/subframeReadableExtractor.ts');
    return {
        name: 'fluentread-subframe-page-context',
        enforce: 'pre' as const,
        resolveId(source: string, importer?: string) {
            if (extractorModule.test(source)) return subframeExtractor;
            if ((source === './readableExtractor' || source === './readableExtractor.ts')
                && importer && browserContextImporter.test(importer)) {
                return subframeExtractor;
            }
            return null;
        },
    };
}

export function extendSubframePageContextBuildConfig(
    entrypoints: readonly {type: string; name?: string}[],
    viteConfig: {plugins?: unknown[]},
): void {
    if (entrypoints.length === 0 || !entrypoints.every((entrypoint) =>
        entrypoint.type === 'content-script' && typeof entrypoint.name === 'string' && SUBFRAME_CONTENT_SCRIPT_NAMES.has(entrypoint.name))) return;
    viteConfig.plugins = [...(viteConfig.plugins ?? []), subframePageContextBuildPlugin()];
}

const CONTENT_SITE_RULES_SCRIPT_NAMES = new Set([
    ...SUBFRAME_CONTENT_SCRIPT_NAMES,
    ...SHARED_CONTENT_SCRIPT_NAMES,
]);

/**
 * Thunderbird 仅运行在 Firefox MV2 产物中；在 Chrome、Edge 与 Safari 构建期将 Thunderbird 后台消息运行时与八语弹窗文案目录
 * 替换为零副作用空桩，避免把 ~20 KB 邮件标签页逻辑与 8 语 JSON 编入非 Firefox 的 background.js / popup 产物。
 */
export function nonFirefoxThunderbirdStubBuildPlugin() {
    const runtimePattern = /[\\/]src[\\/]app[\\/]background[\\/]thunderbirdMessageRuntime(?:\.ts)?$/u;
    const popupMessagesPattern = /[\\/]src[\\/]core[\\/]i18n[\\/]messages[\\/]thunderbirdPopup(?:\.ts)?$/u;
    const virtualRuntimeId = '\0fluentread-thunderbird-runtime-stub';
    const virtualPopupMessagesId = '\0fluentread-thunderbird-popup-messages-stub';
    return {
        name: 'fluentread-non-firefox-thunderbird-stub',
        enforce: 'pre' as const,
        resolveId(source: string, importer?: string) {
            const cleanSource = source.split('?', 1)[0] ?? source;
            if (runtimePattern.test(cleanSource)) return virtualRuntimeId;
            if (popupMessagesPattern.test(cleanSource)) return virtualPopupMessagesId;
            if (cleanSource.startsWith('.') && importer && !importer.startsWith('\0')) {
                const cleanImporter = importer.split('?', 1)[0] ?? importer;
                const resolved = resolve(cleanImporter, '..', cleanSource);
                if (runtimePattern.test(resolved)) return virtualRuntimeId;
                if (popupMessagesPattern.test(resolved)) return virtualPopupMessagesId;
            }
            return null;
        },
        load(id: string) {
            if (id === virtualRuntimeId) {
                return [
                    'export const THUNDERBIRD_MESSAGE_CONTENT_SCRIPT = "content-scripts/content.js";',
                    'export const THUNDERBIRD_TRANSLATE_MESSAGE_TAB_TYPE = "thunderbirdTranslateMessageTab";',
                    'export function createThunderbirdPopupTranslateHandler() { return {type: THUNDERBIRD_TRANSLATE_MESSAGE_TAB_TYPE, async handle() { return {success: false}; }}; }',
                    'export function createThunderbirdBackgroundHandlers() { return []; }',
                    'export function installThunderbirdMessageRuntime() { return {isSupported: false, update: async () => undefined, dispose: () => undefined}; }',
                ].join('\n');
            }
            if (id === virtualPopupMessagesId) {
                return [
                    'const EMPTY = Object.freeze({});',
                    'export const thunderbirdPopupChineseMessages = EMPTY;',
                    'export const thunderbirdPopupMessages = Object.freeze({"zh-CN": EMPTY, "zh-TW": EMPTY, "en-US": EMPTY, "ja-JP": EMPTY, "ko-KR": EMPTY, "fr-FR": EMPTY, "ru-RU": EMPTY, "es-ES": EMPTY});',
                    'export function getThunderbirdPopupMessages() { return EMPTY; }',
                ].join('\n');
            }
            return null;
        },
    };
}

/**
 * 内容脚本（顶层网页与受限子 frame）只消费后台已规范化的域名名单，写入站点规则也会经由后台权威使用完整 tldts 归一化，
 * 不必在每张网页中加载 125 KB+ 的 tldts Public Suffix 数据表；Popup（PopupApp.vue）与划词结果页（selection/page.ts）亦显式复用 subframeDomain 读取已归一化名单，后台与其余扩展 UI 页面继续保留完整 tldts 实现。
 */
export function subframeSiteRulesBuildPlugin(projectRoot = PROJECT_ROOT) {
    const domainModule = /[\\/]src[\\/]core[\\/]site-rules[\\/]domain(?:\.ts)?$/u;
    const subframeDomain = resolve(projectRoot, 'src/core/site-rules/subframeDomain.ts');
    return {
        name: 'fluentread-subframe-site-rules',
        enforce: 'pre' as const,
        resolveId(source: string, importer?: string) {
            const cleanSource = source.split('?', 1)[0] ?? source;
            if (domainModule.test(cleanSource)) return subframeDomain;
            if (cleanSource.startsWith('.') && importer && !importer.startsWith('\0')) {
                const cleanImporter = importer.split('?', 1)[0] ?? importer;
                const resolved = resolve(cleanImporter, '..', cleanSource);
                if (domainModule.test(resolved)) return subframeDomain;
            }
            return null;
        },
    };
}

export function extendSubframeSiteRulesBuildConfig(
    entrypoints: readonly {type: string; name?: string}[],
    viteConfig: {plugins?: unknown[]},
): void {
    if (entrypoints.length === 0 || !entrypoints.every((entrypoint) =>
        entrypoint.type === 'content-script' && typeof entrypoint.name === 'string' && CONTENT_SITE_RULES_SCRIPT_NAMES.has(entrypoint.name))) return;
    viteConfig.plugins = [...(viteConfig.plugins ?? []), subframeSiteRulesBuildPlugin()];
}

function hostPatternMatchesSubframeHost(pattern: string, host: string): boolean {
    const normalizedPattern = pattern.trim().toLowerCase();
    const normalizedHost = host.trim().toLowerCase();
    if (!normalizedPattern || normalizedPattern === '*') return true;
    const base = normalizedPattern.startsWith('*.') ? normalizedPattern.slice(2) : normalizedPattern;
    if (base.includes('*')) return true;
    return base === normalizedHost
        || base.endsWith(`.${normalizedHost}`)
        || normalizedHost.endsWith(`.${base}`);
}

/**
 * 受限子 frame（neteaseMailFrame、supportedFrame）只在固定白名单主机上运行，
 * 构建期按其允许主机静态裁剪站点适配 JSON（established、websites、profiles），避免把全量 129 KB 规则复制进每个子 frame。
 */
export function subframeSiteCatalogBuildPlugin(entrypointName: string, projectRoot = PROJECT_ROOT) {
    const allowedHosts = SUBFRAME_CATALOG_HOSTS[entrypointName];
    if (!allowedHosts) return null;
    const catalogDir = resolve(projectRoot, 'src/core/site-adaptation/catalog');
    const targetFiles = new Set(['established.json', 'websites.json', 'profiles.json'].map(name => resolve(catalogDir, name)));
    const virtualPrefix = `\0fluentread-subframe-site-catalog:${entrypointName}:`;
    let cached: {established: unknown[]; websites: unknown[]; profiles: Record<string, unknown>} | undefined;
    const loadFiltered = () => {
        if (cached) return cached;
        type RawRule = {match?: {hosts?: unknown}; profile?: unknown};
        const matchesAllowed = (rule: RawRule): boolean => {
            const hosts = rule.match?.hosts;
            if (!Array.isArray(hosts) || hosts.length === 0) return true;
            return hosts.some(pattern => typeof pattern === 'string'
                && allowedHosts.some(host => hostPatternMatchesSubframeHost(pattern, host)));
        };
        const established = (JSON.parse(fs.readFileSync(resolve(catalogDir, 'established.json'), 'utf8')) as RawRule[]).filter(matchesAllowed);
        const websites = (JSON.parse(fs.readFileSync(resolve(catalogDir, 'websites.json'), 'utf8')) as RawRule[]).filter(matchesAllowed);
        const allProfiles = JSON.parse(fs.readFileSync(resolve(catalogDir, 'profiles.json'), 'utf8')) as Record<string, unknown>;
        const usedProfiles = new Set<string>();
        for (const rule of [...established, ...websites]) {
            if (typeof rule.profile === 'string' && rule.profile in allProfiles) usedProfiles.add(rule.profile);
        }
        const profiles = Object.fromEntries([...usedProfiles].sort().map(name => [name, allProfiles[name]]));
        cached = {established, websites, profiles};
        return cached;
    };
    return {
        name: 'fluentread-subframe-site-catalog',
        enforce: 'pre' as const,
        resolveId(source: string, importer?: string) {
            if (!importer || !source.endsWith('.json')) return null;
            const resolved = resolve(importer.split('?')[0], '..', source);
            if (!targetFiles.has(resolved)) return null;
            return `${virtualPrefix}${basename(resolved, '.json')}.js`;
        },
        load(id: string) {
            if (!id.startsWith(virtualPrefix)) return null;
            const key = id.slice(virtualPrefix.length, -'.js'.length) as 'established' | 'websites' | 'profiles';
            return `export default ${JSON.stringify(loadFiltered()[key])};`;
        },
    };
}

export function extendSubframeSiteCatalogBuildConfig(
    entrypoints: readonly {type: string; name?: string}[],
    viteConfig: {plugins?: unknown[]},
): void {
    if (entrypoints.length !== 1) return;
    const [entrypoint] = entrypoints;
    if (entrypoint.type !== 'content-script' || typeof entrypoint.name !== 'string') return;
    const plugin = subframeSiteCatalogBuildPlugin(entrypoint.name);
    if (!plugin) return;
    viteConfig.plugins = [...(viteConfig.plugins ?? []), plugin];
}

/** 内容脚本与后台仅注入其产物实际可达的中文界面条目；极轻 MAIN 世界桥/AudioWorklet 跳过注入，所有扩展 UI 页面继续共享完整中文目录块。 */
export function extendScopedChineseCatalogBuildConfig(
    entrypoints: readonly {type: string; name?: string}[],
    viteConfig: {plugins?: unknown[]},
): void {
    const scopedTypes = new Set(['content-script', 'background']);
    if (entrypoints.length === 0
        || isAllBridgesOrWorklet(entrypoints)
        || !entrypoints.every((entrypoint) => scopedTypes.has(entrypoint.type))) return;
    viteConfig.plugins = [...(viteConfig.plugins ?? []), scopedChineseCatalogBuildPlugin()];
}

/** 按入口构建组裁剪不可能命中的 Vite 插件，减少 13 组串行构建中无关插件的 hook 调度开销。 */
export function pruneEntrypointVitePlugins(
    entrypoints: readonly {type: string; name?: string}[],
    viteConfig: {plugins?: unknown[]},
): void {
    if (entrypoints.length === 0 || !Array.isArray(viteConfig.plugins) || viteConfig.plugins.length === 0) return;
    const removed = new Set<string>();
    const allBridgesOrWorklet = isAllBridgesOrWorklet(entrypoints);
    const allNonUiScripts = entrypoints.every((entrypoint) =>
        entrypoint.type === 'background' || entrypoint.type === 'unlisted-script'
        || (typeof entrypoint.name === 'string' && BRIDGE_OR_WORKLET_NAMES.has(entrypoint.name)));
    const allBackground = entrypoints.every((entrypoint) => entrypoint.type === 'background');
    const allContentScripts = entrypoints.every((entrypoint) => entrypoint.type === 'content-script');
    const allSubframeContentScripts = allContentScripts && entrypoints.every((entrypoint) =>
        typeof entrypoint.name === 'string' && SUBFRAME_CONTENT_SCRIPT_NAMES.has(entrypoint.name));
    const allYoutubeEmbed = allContentScripts && entrypoints.every((entrypoint) => entrypoint.name === 'youtubeEmbed');
    if (allNonUiScripts) {
        removed.add('vite:vue');
        removed.add('fluentread-defuddle-entity-decoder');
    }
    if (allBackground) {
        for (const name of BACKGROUND_UNUSED_PLUGIN_NAMES) removed.add(name);
    }
    if (allContentScripts || allBridgesOrWorklet) {
        for (const name of NON_CONTENT_SCRIPT_PLUGIN_NAMES) removed.add(name);
    }
    if (allSubframeContentScripts || allBridgesOrWorklet) {
        removed.add('fluentread-defuddle-entity-decoder');
    }
    if (allYoutubeEmbed) {
        for (const name of YOUTUBE_EMBED_UNUSED_PLUGIN_NAMES) removed.add(name);
    }
    if (allBridgesOrWorklet) {
        removed.add('fluentread-deferred-franc-models');
        removed.add('fluentread-extension-csp-vendor');
        removed.add('fluentread-entities-slim');
    }
    if (removed.size === 0) return;
    viteConfig.plugins = viteConfig.plugins.filter((plugin) => {
        if (!plugin || typeof plugin !== 'object' || Array.isArray(plugin)) return true;
        const name = (plugin as {name?: unknown}).name;
        return typeof name !== 'string' || !removed.has(name);
    });
}

/**
 * 阻止 Rolldown/OXC 压缩器把 tldts 的 68 KB Public Suffix 字符串常量内联到 3 处调用点，
 * 避免 background.js 与两份 domain-parser chunk 各自重复携带 ~136 KB 冗余字面量。
 */
export function tldtsLabelTextNoInlineBuildPlugin() {
    const tldtsTrieModule = /[\\/]node_modules[\\/]tldts[\\/]dist[\\/]es6[\\/]src[\\/]data[\\/]trie\.js$/u;
    const labelDeclPattern = /\bexport const labelText = ("[^"]+");/u;
    return {
        name: 'fluentread-tldts-no-inline',
        transform: {
            filter: {id: tldtsTrieModule},
            handler(code: string, id: string) {
                if (!tldtsTrieModule.test(id)) return null;
                if (!labelDeclPattern.test(code)) return null;
                const transformed = code.replace(
                    labelDeclPattern,
                    'export let labelText = $1;\nif (typeof labelText !== "string") labelText = "";',
                );
                return {code: transformed, map: null};
            },
        },
    };
}

/**
 * 内容脚本运行在任意第三方宿主页面（含启用 `require-trusted-types-for 'script'` 的站点），
 * 禁用 Vue 模板编译器 `hoistStatic` 以杜绝 `stringifyStatic -> createStaticVNode -> insertStaticContent(innerHTML)`；
 * 扩展 UI 页面保留默认静态提升与字符串化优化。
 */
export function configureContentScriptVuePlugin(
    entrypoints: readonly {type: string; name?: string}[],
    viteConfig: {plugins?: unknown[]},
): void {
    if (entrypoints.length === 0
        || !Array.isArray(viteConfig.plugins)
        || viteConfig.plugins.length === 0
        || !entrypoints.every((entrypoint) => entrypoint.type === 'content-script')) return;
    let replaced = false;
    const nextPlugins = viteConfig.plugins.map((plugin) => {
        if (!plugin || typeof plugin !== 'object' || Array.isArray(plugin)) return plugin;
        if ((plugin as {name?: unknown}).name !== 'vite:vue') return plugin;
        replaced = true;
        return vue({template: {compilerOptions: {hoistStatic: false}}});
    });
    if (replaced) viteConfig.plugins = nextPlugins;
}

/** 为 legacy Rollup/unplugin 的 resolveId/load/transform 钩子挂接 Rolldown 原生过滤器，在 Rust 侧跳过无关模块以减少跨边界调用。 */
export function attachRolldownTransformFilters(viteConfig: {plugins?: unknown[]}): void {
    if (!Array.isArray(viteConfig.plugins) || viteConfig.plugins.length === 0) return;
    const attachHookFilter = (hook: unknown, filter: RolldownIdFilter | RolldownTransformFilter | undefined): unknown => {
        if (!filter || !hook) return hook;
        if (typeof hook === 'function') return {filter, handler: hook};
        if (typeof hook === 'object' && !('filter' in hook)) return {...hook, filter};
        return hook;
    };
    const apply = (entry: unknown): unknown => {
        if (Array.isArray(entry)) return entry.map(apply);
        if (!entry || typeof entry !== 'object') return entry;
        const plugin = entry as {name?: unknown; resolveId?: unknown; load?: unknown; transform?: unknown};
        if (typeof plugin.name !== 'string') return entry;
        const filters: RolldownHookFilters | undefined = plugin.name === 'fluentread-extension-shared-content-bridge'
            ? {resolveId: {id: getSharedContentBridgeResolveIdFilter()}}
            : ROLLDOWN_HOOK_FILTERS[plugin.name];
        if (!filters) return entry;
        let next: Record<string, unknown> | undefined;
        for (const hookName of ['resolveId', 'load', 'transform'] as const) {
            const current = plugin[hookName];
            const wrapped = attachHookFilter(current, filters[hookName]);
            if (wrapped !== current) {
                next ??= {...plugin};
                next[hookName] = wrapped;
            }
        }
        return next ?? entry;
    };
    viteConfig.plugins = viteConfig.plugins.map(apply);
}

const MODULE_WORKER_NAMES: ReadonlySet<string> = new Set([
    'localTranslationWorker',
    'localTtsWorker',
    'videoTranscriptionWorker',
    'mangaInferenceWorker',
    'readingAnnotationWorker',
    'dictionaryImportWorker',
    'pdfLayoutWorker',
]);

const EXTENSION_UI_PAGE_TYPES: ReadonlySet<string> = new Set(['popup', 'options', 'unlisted-page', 'sidepanel']);

/** 这些入口都由 new Worker(..., {type: 'module'}) 启动，可共享一次 ESM 构建及依赖 chunk。 */
export function groupModuleWorkers(groups: EntrypointGroup[]): void {
    const workers = groups.filter((group): group is Entrypoint =>
        !Array.isArray(group) && group.type === 'unlisted-script' && MODULE_WORKER_NAMES.has(group.name));
    if (workers.length < 2) return;
    const index = groups.indexOf(workers[0]);
    for (const worker of workers) groups.splice(groups.indexOf(worker), 1);
    // 只组合明确使用模块加载的自有 Worker；classic background 与轻桥仍由 WXT 单独打包。
    groups.splice(index, 0, workers);
}

function isModuleBackgroundEntrypoint(entry: {type: string; options?: unknown}): boolean {
    return entry.type === 'background'
        && (entry.options as {type?: unknown} | undefined)?.type === 'module';
}

/**
 * 将同属扩展源的模块 Worker 合并入扩展 UI 页面多页构建组，使词典与离屏 Worker 复用 UI 页面共享块；
 * MV3 ESM background 保持独立构建组，确保后台继续获得 scoped zh-CN 裁剪且不导致扩展 UI 页面跳过 remoteConfigStorageBuildPlugin。
 */
export function mergeModuleWorkersIntoExtensionPages(groups: EntrypointGroup[]): void {
    // WXT 0.21+ 默认将 MV3 ESM background（options.type === 'module'）与扩展 HTML 页面合并到同一 esm 组；
    // 先将其拆回独立单元素 ESM 组 [background]，使 UI 页面组继续启用 remoteConfigStorage、compactChineseCatalog、
    // extensionSharedContentBridge、popupCraftSkinSplit 与 ui codeSplitting，同时让 MV3 ESM background 获得 scoped zh-CN 裁剪。
    for (let i = 0; i < groups.length; i += 1) {
        const group = groups[i];
        if (!Array.isArray(group) || !group.some((entry) => EXTENSION_UI_PAGE_TYPES.has(entry.type))) continue;
        const moduleBackgrounds = group.filter(isModuleBackgroundEntrypoint);
        if (moduleBackgrounds.length === 0) continue;
        const remaining = group.filter((entry) => !isModuleBackgroundEntrypoint(entry));
        if (remaining.length > 0 && hasExtensionUiPages(remaining)) {
            groups[i] = remaining;
            groups.splice(i + 1, 0, moduleBackgrounds);
            i += 1;
        }
    }
    const pagesIndex = groups.findIndex((group) => Array.isArray(group) && hasExtensionUiPages(group));
    if (pagesIndex < 0) return;
    const pagesGroup = groups[pagesIndex] as Entrypoint[];
    const workersIndex = groups.findIndex((group) => Array.isArray(group)
        && group.length > 0
        && group.every((entry) => entry.type === 'unlisted-script' && MODULE_WORKER_NAMES.has(entry.name)));
    if (workersIndex >= 0) {
        const workersGroup = groups[workersIndex] as Entrypoint[];
        pagesGroup.push(...workersGroup);
        groups.splice(workersIndex, 1);
    }
}

/** 判断当前构建组是否为共享 ESM 依赖块的内容脚本组合。 */
export function isSharedContentScriptGroup(entrypoints: readonly {type: string; name?: string}[]): boolean {
    return entrypoints.length >= 2 && entrypoints.every((entrypoint) =>
        entrypoint.type === 'content-script'
        && typeof entrypoint.name === 'string'
        && SHARED_CONTENT_SCRIPT_NAMES.has(entrypoint.name));
}

/** 判断构建组是否包含扩展 UI 页面（允许同时合并模块 Worker）。 */
export function hasExtensionUiPages(entrypoints: readonly {type: string; name?: string; options?: unknown}[]): boolean {
    return entrypoints.length > 0
        && entrypoints.some((entrypoint) => EXTENSION_UI_PAGE_TYPES.has(entrypoint.type))
        && entrypoints.every((entrypoint) => EXTENSION_UI_PAGE_TYPES.has(entrypoint.type)
            || (entrypoint.type === 'unlisted-script' && typeof entrypoint.name === 'string' && MODULE_WORKER_NAMES.has(entrypoint.name)));
}

/**
 * 跨构建组共享的纯 ESM 依赖清单：由内容脚本构建组统一导出至 content-scripts/chunks/shared-*.esm.js，
 * 扩展 UI 页面、模块 Worker 与 MV3 ESM background 直接通过同源绝对路径 import 复用，消除跨构建组重复打包。
 */
export interface SharedContentBridgeTarget {
    readonly entryName: string;
    readonly virtualId: string;
    readonly runtimeUrl: string;
    readonly exportCode: string;
    readonly bareSpecifiers?: readonly string[];
    readonly aliasBareSpecifiers?: readonly string[];
    readonly localFiles?: readonly string[];
    readonly aliasLocalFiles?: readonly string[];
}

const SHARED_CONTENT_BRIDGE_PREFIX = '\0fluentread-shared-entry:';

function defineBridgeBundle(
    id: string,
    options: {
        bareSpecifiers?: readonly string[];
        aliasBareSpecifiers?: readonly string[];
        defaultOnlyBareSpecifiers?: readonly string[];
        localFiles?: readonly string[];
        aliasLocalFiles?: readonly string[];
    },
): SharedContentBridgeTarget {
    const lines: string[] = [];
    const bareSpecifiers: string[] = [];
    for (const specifier of options.bareSpecifiers ?? []) {
        bareSpecifiers.push(specifier);
        lines.push(`export * from '${specifier}';`);
    }
    for (const specifier of options.defaultOnlyBareSpecifiers ?? []) {
        bareSpecifiers.push(specifier);
        lines.push(`export {default} from '${specifier}';`);
    }
    const localFiles = options.localFiles ?? [];
    for (const localFile of localFiles) {
        lines.push(`export * from '@/${localFile.replace(/\.ts$/u, '')}';`);
    }
    const aliasLocalFiles = options.aliasLocalFiles ?? [];
    const aliasBareSpecifiers = options.aliasBareSpecifiers ?? [];
    return {
        entryName: `shared-${id}`,
        virtualId: `${SHARED_CONTENT_BRIDGE_PREFIX}${id}`,
        runtimeUrl: `/content-scripts/chunks/shared-${id}.esm.js`,
        exportCode: `${lines.join('\n')}\n`,
        ...(bareSpecifiers.length > 0 ? {bareSpecifiers} : {}),
        ...(aliasBareSpecifiers.length > 0 ? {aliasBareSpecifiers} : {}),
        ...(localFiles.length > 0 ? {localFiles} : {}),
        ...(aliasLocalFiles.length > 0 ? {aliasLocalFiles} : {}),
    };
}

export const SHARED_CONTENT_BRIDGE_TARGETS: readonly SharedContentBridgeTarget[] = [
    defineBridgeBundle('vue', {
        bareSpecifiers: ['vue'],
        localFiles: ['src/ui/i18n/legacyDom.ts'],
    }),
    defineBridgeBundle('defuddle', {defaultOnlyBareSpecifiers: ['defuddle']}),
    defineBridgeBundle('entities', {
        bareSpecifiers: ['entities'],
        aliasBareSpecifiers: [
            'entities/lib/decode.js',
            'entities/lib/esm/decode.js',
            'entities/lib/escape.js',
            'entities/lib/esm/escape.js',
        ],
        localFiles: ['src/shared/text/htmlEntities.ts'],
    }),
    defineBridgeBundle('service-brand-icons', {
        localFiles: ['src/ui/assets/serviceBrandIcons.ts'],
    }),
    defineBridgeBundle('markdown', {
        localFiles: ['src/services/translation/context/markdown.ts'],
    }),
    defineBridgeBundle('site-adaptation', {
        localFiles: [
            'src/core/site-adaptation/catalog.ts',
            'src/core/site-adaptation/compiler.ts',
            'src/core/site-adaptation/facebookPublicPostDialogLabel.ts',
            'src/core/site-adaptation/facebookPublicPostReplySummary.ts',
            'src/core/site-adaptation/facebookPublicPostControls.ts',
            'src/core/site-adaptation/bbcCreditCaption.ts',
            'src/core/site-adaptation/xGifLabel.ts',
        ],
    }),
    defineBridgeBundle('translation-dom', {
        localFiles: [
            'src/core/translation/text.ts',
            'src/core/translation/layout.ts',
            'src/core/translation/engine.ts',
            'src/core/translation/dom.ts',
            'src/core/translation/serialization.ts',
            'src/core/translation/inlineCodeProtocol.ts',
            'src/core/translation/engineDiscovery.ts',
            'src/core/translation/wrappedParagraphs.ts',
            'src/core/translation/adapters/declarative.ts',
            'src/core/translation/layoutMeasurements.ts',
            'src/features/selection-translation/domain/selectionFilter.ts',
            'src/features/selection-translation/content/clickSelection.ts',
            'src/features/selection-translation/speech/browserSpeech.ts',
            'src/features/reading-assistant/selectionContext.ts',
            'src/ui/translationLoadingIndicator.ts',
        ],
    }),
    defineBridgeBundle('lang-detect', {
        bareSpecifiers: ['franc-min'],
        localFiles: [
            'src/core/language/detect.ts',
            'src/core/language/identify.ts',
            'src/core/language/chineseVariants.ts',
            'src/core/language/chineseText.ts',
            'src/core/language/statistical.ts',
            'src/core/language/functionWordData.ts',
            'src/core/language/technicalTokens.ts',
            'src/core/language/lexicon.ts',
            'src/core/language/supplement.ts',
            'src/core/translation/resultValidation.ts',
            'src/core/translation/targetResult.ts',
            'src/core/translation/documentInlineMarkers.ts',
            'src/core/translation/inlineCodeMarkers.ts',
            'src/features/image-translation/background/imageTextTranslator.ts',
            'src/features/selection-translation/domain/directionAndState.ts',
            'src/features/document-translation/core/materialLocator.ts',
            'src/features/vocabulary/materialModel.ts',
            'src/features/vocabulary/materialSource.ts',
        ],
    }),
    defineBridgeBundle('highlight', {
        localFiles: [
            'src/features/information-highlight/domain/keywords.ts',
            'src/features/information-highlight/domain/presentation.ts',
        ],
    }),
    defineBridgeBundle('ui-primitives', {
        localFiles: [
            // 纯零耦合原语叶模块：严禁依赖 cs-shared-core 或 cs-config-runtime，供 Popup、UI 与内容脚本共享
            'src/platform/browser/capabilities.ts',
            'src/core/i18n/language.ts',
            'src/core/i18n/serviceLabels.ts',
            'src/features/full-page-translation/toolbarStatus.ts',
            'src/core/language/codes.ts',
            'src/core/language/chinese.ts',
            'src/core/language/catalog.ts',
            'src/core/config/catalog/targetLanguageLabels.ts',
            'src/core/config/catalog/services.ts',
            'src/core/config/freeTranslation.ts',
            'src/platform/dom/visualViewport.ts',
            'src/core/site-rules/subframeDomain.ts',
            'src/core/config/interfaceAppearance.ts',
            'src/core/config/interfaceSkinRandom.ts',
            'src/core/hotkey/index.ts',
            'src/core/config/areaTranslation.ts',
            'src/core/config/sectionTranslation.ts',
            'src/services/translation/errors.ts',
            'src/core/config/popupViewModel.ts',
        ],
    }),
    defineBridgeBundle('core', {
        bareSpecifiers: ['@ctrl/tinycolor', '@wxt-dev/storage'],
        localFiles: [
            // Lightweight language scripts & part-of-speech helpers (no franc-min / statistical detection tables)
            'src/core/language/scripts.ts',
            'src/core/language/partOfSpeech.ts',
            // Config model, schemas, catalogs & pure normalization
            'src/core/config/model/configClass.ts',
            'src/core/config/model/normalizeConfig.ts',
            'src/core/config/model/providerNormalization.ts',
            'src/core/config/model/normalizeVideoAndMedia.ts',
            'src/core/config/model/modelMigration.ts',
            'src/core/config/model/interactionDefaults.ts',
            'src/core/config/model/clone.ts',
            'src/core/config/constants.ts',
            'src/core/config/validation.ts',
            'src/core/config/writing.ts',
            'src/core/config/translationAppearance.ts',
            'src/core/config/videoSubtitleAppearance.ts',
            'src/core/config/videoSentenceLearningAppearance.ts',
            'src/core/config/videoSubtitleShortcut.ts',
            'src/core/config/localTranslation.ts',
            'src/core/config/selectionTts.ts',
            'src/core/config/selectionDictionary.ts',
            'src/core/config/compositeTranslation.ts',
            'src/core/config/credentialBinding.ts',
            'src/core/config/vision.ts',
            'src/core/config/catalog/models.ts',
            'src/core/config/catalog/options.ts',
            'src/core/config/catalog/regions.ts',
            'src/core/config/catalog/prompts.ts',
            'src/core/config/catalog/serviceTypes.ts',
            'src/core/config/sentenceHighlight.ts',
            'src/core/config/quickTranslation.ts',
            'src/core/config/dictionaryWorkspace.ts',
            'src/core/config/apiKeyCheckIdentity.ts',
            'src/core/config/doubaoSeedTranslation.ts',
            'src/core/config/deeplx.ts',
            'src/core/config/deepl.ts',
            'src/core/config/azure.ts',
            'src/core/config/serviceAvailability.ts',
            'src/core/config/informationHighlight.ts',
            'src/core/config/credentials.ts',
            'src/core/config/mutations.ts',
            'src/core/config/transfer.ts',
            'src/core/config/nativeAsr.ts',
            'src/core/config/translationLoadingStyle.ts',
            'src/core/config/pageTranslation.ts',
            'src/core/config/customOpenAI.ts',
            'src/core/config/requestLimits.ts',
            'src/core/config/localTts.ts',
            'src/core/config/paragraphCopy.ts',
            'src/core/config/scheduling.ts',
            'src/core/config/commandPalette.ts',
            'src/core/config/customBody.ts',
            'src/core/config/modelThinking.ts',
            'src/core/config/apiKeys.ts',
            'src/core/config/requestHeaders.ts',
            'src/core/config/aiMultiSegment.ts',
            'src/core/config/translationCache.ts',
            'src/core/config/videoCourse.ts',
            'src/core/config/aiRequestTimeout.ts',
            // Core lightweight schemas, i18n, messaging & model helpers
            'src/core/glossary/model.ts',
            'src/core/privacy/policy.ts',
            'src/core/site-adaptation/schema.ts',
            'src/core/download/progress.ts',
            'src/core/context-menu/domain.ts',
            'src/core/messaging/video.ts',
            'src/core/messaging/readingAnnotation.ts',
            'src/core/messaging/validation.ts',
            'src/core/messaging/inference.ts',
            'src/core/harness/promptDefaults.ts',
            'src/core/i18n/remoteLanguagePacks.ts',
            'src/core/assets/mirrors.ts',
            'src/core/tts/speechProgress.ts',
            'src/core/readingAnnotation.ts',
            // Pure worker-clean platform & shared utilities (never include webextension-polyfill / WXT browser APIs)
            'src/platform/http/errors.ts',
            'src/platform/http/runtime.ts',
            'src/platform/storage/credentialContext.ts',
            'src/platform/storage/configEncryption.ts',
            'src/platform/assets/verifiedAssetCache.ts',
            'src/platform/chatgpt-plan/buildMode.ts',
            'src/shared/dom/editingTarget.ts',
            'src/shared/dom/downloadTextFile.ts',
            'src/shared/function/throttle.ts',
            'src/shared/function/truncateUtf16.ts',
            'src/shared/function/sha256.ts',
            'src/core/config/sensitiveKeys.ts',
        ],
        aliasLocalFiles: [
            'src/core/config/model.ts',
        ],
    }),
    defineBridgeBundle('text-processing', {
        localFiles: [
            'src/core/glossary/match.ts',
            'src/core/glossary/protection.ts',
            'src/core/glossary/commonWebTerms.ts',
            'src/core/glossary/transfer.ts',
            'src/core/glossary/revisionMemo.ts',
            'src/core/privacy/detect.ts',
            'src/core/harness/evidence.ts',
            'src/core/personal-corrections/matching.ts',
            'src/core/personal-corrections/model.ts',
            'src/core/personal-corrections/store.ts',
            'src/core/translation/documentLiterals.ts',
            'src/core/translation/nativeBatch.ts',
            'src/core/translation/emojiLiterals.ts',
            'src/core/translation/subtitleContext.ts',
            'src/core/translation/languages.ts',
            'src/core/translation/result.ts',
            'src/core/translation/slotProtocol.ts',
            'src/core/translation/documentMathProtection.ts',
            'src/core/xml/safeXml.ts',
        ],
        aliasLocalFiles: [
            'src/core/personal-corrections/public.ts',
        ],
    }),
    defineBridgeBundle('services-core', {
        localFiles: [
            'src/services/translation/requestSnapshot.ts',
            'src/services/translation/context/discourse.ts',
            'src/services/translation/context/pageDiscourse.ts',
            'src/services/translation/context/policy.ts',
            'src/services/translation/types.ts',
            'src/services/translation/requestScheduler.ts',
            'src/services/personal-corrections/protocol.ts',
        ],
    }),
    defineBridgeBundle('config-runtime', {
        localFiles: [
            'src/services/translation/capabilities.ts',
            'src/services/config/application.ts',
            'src/services/config/authority.ts',
            'src/services/config/mutationClient.ts',
            'src/services/config/historyRuntime.ts',
            'src/services/config/history.ts',
            'src/services/config/count.ts',
            'src/services/config/protocol.ts',
            'src/services/config/schema.ts',
        ],
    }),
    defineBridgeBundle('feature-domains', {
        localFiles: [
            'src/core/config/manga.ts',
            'src/core/config/mangaSiteCatalog.ts',
            'src/core/config/mangaReaderProfiles.ts',
            'src/features/video-subtitle/frameProtocol.ts',
            'src/features/video-subtitle/transcription.ts',
            'src/features/image-translation/core.ts',
            'src/features/image-translation/core/remoteImage.ts',
            'src/features/image-translation/core/mangaNumeric.ts',
            'src/features/image-translation/core/imageEncoding.ts',
            'src/features/image-translation/mangaPatchResult.ts',
            'src/features/image-translation/ocrLanguages.ts',
            'src/features/image-translation/textBoundary.ts',
            'src/features/image-translation/resultReadiness.ts',
            'src/features/image-translation/failure.ts',
            'src/features/image-translation/progress.ts',
            'src/features/selection-translation/domain/shadowSelection.ts',
            'src/features/selection-translation/domain/popupPosition.ts',
            'src/features/selection-translation/protocol.ts',
            'src/features/selection-translation/dictionary/presentation.ts',
            'src/features/selection-translation/dictionary/model.ts',
            'src/features/selection-translation/services/wordNormalization.ts',
            'src/features/selection-translation/pageZoom.ts',
            'src/features/reading-assistant/evidenceAnchor.ts',
            'src/features/reading-assistant/sentenceAnalysis.ts',
            'src/features/reading-assistant/answerFormat.ts',
            'src/features/vocabulary/domain/expressionMatcher.ts',
            'src/features/vocabulary/materialOriginalText.ts',
            'src/features/vocabulary/source.ts',
            'src/features/vocabulary/materialProtocol.ts',
            'src/features/vocabulary/protocol.ts',
            'src/features/full-page-translation/qqMailFrames.ts',
            'src/features/full-page-translation/embeddedFrames.ts',
            'src/features/full-page-translation/neteaseMailFrames.ts',
            'src/features/area-translation/core.ts',
            'src/features/document-translation/core/paperPdfSites.ts',
            'src/features/hypothesis/selection.ts',
            'src/features/share-card/export.ts',
        ],
    }),
];

function escapeChunkModulePath(file: string): string {
    return file.replace(/\.ts$/u, '').replace(/[.*+?^${}()|[\]\\]/gu, '\\$&').replaceAll('/', '[\\\\/]');
}

function buildChunkModulePattern(files: readonly string[], extraBranches: readonly string[] = []): RegExp {
    const branches = [
        ...extraBranches,
        ...(files.length > 0 ? [`[\\\\/](?:${files.map(escapeChunkModulePath).join('|')})(?:\\.[jt]s)?$`] : []),
    ];
    return new RegExp(`(?:${branches.join('|')})`, 'u');
}

const SHARED_SITE_ADAPTATION_CHUNK_PATTERN = buildChunkModulePattern(
    [
        ...(SHARED_CONTENT_BRIDGE_TARGETS.find((target) => target.entryName === 'shared-site-adaptation')?.localFiles ?? []),
        'src/core/site-adaptation/hostIndex.ts',
        'src/core/site-adaptation/literalLabel.ts',
        'src/core/site-adaptation/xProtectedChrome.ts',
        'src/core/site-adaptation/xVideoMutationRescan.ts',
        'src/core/site-adaptation/session.ts',
        'src/core/translation/registry.ts',
        'src/core/translation/current.ts',
        'src/core/translation/public.ts',
    ],
    ['[\\\\/]src[\\\\/]core[\\\\/]site-adaptation[\\\\/]catalog[\\\\/]'],
);

const SHARED_TRANSLATION_DOM_CHUNK_PATTERN = buildChunkModulePattern([
    ...(SHARED_CONTENT_BRIDGE_TARGETS.find((target) => target.entryName === 'shared-translation-dom')?.localFiles ?? []),
    'src/core/translation/engineAncestry.ts',
    'src/core/translation/manpage.ts',
    'src/core/translation/tagMetadata.ts',
    'src/core/translation/visual.ts',
    'src/core/translation/inertClone.ts',
    'src/core/translation/liveData.ts',
    'src/core/translation/internal.ts',
    // formSafety 依赖 dom.ts（translation-dom 块）；留在 cs-shared-core 会形成 shared-core ↔ translation-dom 的块级循环导入，
    // 内容运行时动态加载时模块顶层读取到未初始化的导出。
    'src/core/translation/formSafety.ts',
    'src/features/selection-translation/core.ts',
    'src/features/selection-translation/core/public.ts',
]);

const SHARED_LANG_DETECT_CHUNK_PATTERN = buildChunkModulePattern(
    [
        ...(SHARED_CONTENT_BRIDGE_TARGETS.find((target) => target.entryName === 'shared-lang-detect')?.localFiles ?? []),
        'src/core/language/confidence.ts',
        'src/core/language/localTranslation.ts',
        'src/core/language/pagePrimaryLanguage.ts',
        'src/core/translation/font.ts',
        'src/core/translation/markupAlignment.ts',
        'src/features/document-translation/material/public.ts',
        'src/features/image-translation/background/operationRegistry.ts',
    ],
    ['[\\\\/]node_modules[\\\\/](?:franc-min|trigram-utils|n-gram|collapse-white-space)[\\\\/]'],
);

const SHARED_HIGHLIGHT_CHUNK_PATTERN = /[\\/]src[\\/]features[\\/]information-highlight[\\/]domain[\\/]/u;

const SHARED_FEATURE_DOMAINS_CHUNK_PATTERN = buildChunkModulePattern([
    ...(SHARED_CONTENT_BRIDGE_TARGETS.find((target) => target.entryName === 'shared-feature-domains')?.localFiles ?? []),
    'src/features/document-translation/core/arxivPaperUrl.ts',
]);

const SHARED_SERVICES_CORE_CHUNK_PATTERN = buildChunkModulePattern([
    ...(SHARED_CONTENT_BRIDGE_TARGETS.find((target) => target.entryName === 'shared-services-core')?.localFiles ?? []),
]);

const SHARED_CONFIG_RUNTIME_CHUNK_PATTERN = buildChunkModulePattern([
    ...(SHARED_CONTENT_BRIDGE_TARGETS.find((target) => target.entryName === 'shared-config-runtime')?.localFiles ?? []),
    'src/services/config/authorityState.ts',
    'src/services/config/authorityPersistence.ts',
    'src/services/config/authoritySync.ts',
    'src/services/config/mutationClientState.ts',
    'src/services/config/mutationClientExecution.ts',
]);

const SHARED_TEXT_PROCESSING_CHUNK_PATTERN = buildChunkModulePattern([
    ...(SHARED_CONTENT_BRIDGE_TARGETS.find((target) => target.entryName === 'shared-text-processing')?.localFiles ?? []),
    'src/core/glossary/index.ts',
    'src/core/glossary/tbx.ts',
    'src/core/personal-corrections/public.ts',
]);

const SHARED_UI_PRIMITIVES_CHUNK_PATTERN = buildChunkModulePattern([
    ...(SHARED_CONTENT_BRIDGE_TARGETS.find((target) => target.entryName === 'shared-ui-primitives')?.localFiles ?? []),
]);

const SHARED_CORE_CHUNK_MODULE_PATHS: readonly string[] = [
    ...(SHARED_CONTENT_BRIDGE_TARGETS.find((target) => target.entryName === 'shared-core')?.localFiles ?? []),
    'src/core/config/sensitiveKeys.ts',
    'src/core/config/sectionTranslationRules.ts',
    'src/platform/dom/fullscreen.ts',
    'src/core/site-adaptation/officialRelease.ts',
    'src/core/config/harness.ts',
    'src/core/config/inputTranslation.ts',
    'src/core/config/writingReadiness.ts',
    'src/core/config/nativeBatch.ts',
    'src/core/config/mangaNormalization.ts',
    'src/core/config/model/normalizeProvidersAndLimits.ts',
    'src/core/config/model/normalizeInputAndShortcuts.ts',
];

const SHARED_CORE_CHUNK_PATTERN = new RegExp(
    `(?:[\\\\/]node_modules[\\\\/](?:@ctrl[\\\\/]tinycolor|@wxt-dev[\\\\/]storage|@noble[\\\\/][^\\\\/]+|dequal|async-mutex)[\\\\/]|[\\\\/]src[\\\\/]shared[\\\\/](?!text[\\\\/]htmlEntities(?:\\.[jt]s)?$)|[\\\\/]src[\\\\/]core[\\\\/](?:language|config|glossary|privacy|site-adaptation|download|context-menu|messaging|personal-corrections|translation)[\\\\/]|[\\\\/](?:${SHARED_CORE_CHUNK_MODULE_PATHS
        .map(escapeChunkModulePath)
        .join('|')})(?:\\.[jt]s)?$)`,
    'u',
);

const SHARED_CONTENT_BRIDGE_BY_VIRTUAL_ID = new Map(
    SHARED_CONTENT_BRIDGE_TARGETS.map((target) => [target.virtualId, target]),
);

function escapeRegExpLiteral(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/** 按共享桥接清单动态构造精确的 Rolldown resolveId 过滤器，避免跨边界拦截无关相对路径与 node_modules 资源。 */
export function buildSharedContentBridgeResolveIdFilter(
    targets: readonly SharedContentBridgeTarget[] = SHARED_CONTENT_BRIDGE_TARGETS,
): RegExp {
    const bareSpecifiers = new Set<string>();
    const localBasenames = new Set<string>();
    for (const target of targets) {
        for (const specifier of [...(target.bareSpecifiers ?? []), ...(target.aliasBareSpecifiers ?? [])]) {
            bareSpecifiers.add(specifier);
        }
        for (const localFile of [...(target.localFiles ?? []), ...(target.aliasLocalFiles ?? [])]) {
            const name = basename(localFile).replace(/\.ts$/u, '');
            localBasenames.add(name);
        }
    }
    const bareAlt = [...bareSpecifiers].sort().map(escapeRegExpLiteral).join('|');
    const localAlt = [...localBasenames].sort().map(escapeRegExpLiteral).join('|');
    const branches: string[] = [];
    if (bareAlt) branches.push(`^(?:${bareAlt})$`);
    if (localAlt) branches.push(`[\\\\/](?:${localAlt})(?:\\.ts)?(?:\\?.*)?$`);
    return new RegExp(`(?:${branches.join('|')})`);
}

let cachedSharedContentBridgeResolveIdFilter: RegExp | undefined;
function getSharedContentBridgeResolveIdFilter(): RegExp {
    return (cachedSharedContentBridgeResolveIdFilter ??= buildSharedContentBridgeResolveIdFilter());
}

/**
 * 在扩展 UI 页面、模块 Worker 与 MV3 ESM background 构建组中，将已随内容脚本产出的纯共享 ESM 模块改为同源外部引用，
 * 复用 content-scripts/chunks/shared-*.esm.js 单一副本，不扩大 web_accessible_resources 暴露面。
 */
const CONFIG_STORE_MODULE_PATTERN = /[\\/]src[\\/]services[\\/]config[\\/]store\.ts$/u;
const CORE_I18N_INDEX_PATTERN = /[\\/]src[\\/]core[\\/]i18n[\\/]index\.ts$/u;
const CONFIG_STORE_APP_LINE = 'const application = createConfigApplication({storage: configStorage, trustedContext: isTrustedCredentialStorageContext()});';
const CONFIG_STORE_START_LINE = 'void application.start();';
const CORE_I18N_STAR_REEXPORT = "export * from './language';";
const CORE_I18N_NAMED_REEXPORT = "export {DEFAULT_UI_LANGUAGE, UI_LANGUAGE_BUNDLE_DIRECTORY, getUiLanguageBundlePath, UI_LANGUAGE_OPTIONS, normalizeUiLanguage, resolveUiLanguageFromLocale, getUiLanguageDisplayLabel} from './language';";

function transformSharedRealmConfigStore(code: string, id: string): {code: string; map: null} | null {
    const cleanId = id.split('?', 1)[0] ?? id;
    if (!CONFIG_STORE_MODULE_PATTERN.test(cleanId)) return null;
    if (!code.includes(CONFIG_STORE_APP_LINE) || !code.includes(CONFIG_STORE_START_LINE)) return null;
    const transformed = code
        .replace(
            CONFIG_STORE_APP_LINE,
            'const __frStoreHolder = globalThis as {__FLUENTREAD_CONFIG_APP__?: ReturnType<typeof createConfigApplication>};\n'
            + 'const __frExistingApp = __frStoreHolder.__FLUENTREAD_CONFIG_APP__;\n'
            + 'const application = __frExistingApp ?? (__frStoreHolder.__FLUENTREAD_CONFIG_APP__ = createConfigApplication({storage: configStorage, trustedContext: isTrustedCredentialStorageContext()}));',
        )
        .replace(CONFIG_STORE_START_LINE, 'if (!__frExistingApp) void application.start();');
    return {code: transformed, map: null};
}

export function extensionSharedContentBridgePlugin(projectRoot = PROJECT_ROOT) {
    const exactSourceMap = new Map<string, string>();
    const localPathMap = new Map<string, string>();
    for (const target of SHARED_CONTENT_BRIDGE_TARGETS) {
        for (const bareSpecifier of [...(target.bareSpecifiers ?? []), ...(target.aliasBareSpecifiers ?? [])]) {
            exactSourceMap.set(bareSpecifier, target.runtimeUrl);
        }
        for (const localFile of [...(target.localFiles ?? []), ...(target.aliasLocalFiles ?? [])]) {
            const fullPath = normalizeModulePath(resolve(projectRoot, localFile));
            localPathMap.set(fullPath, target.runtimeUrl);
            if (fullPath.endsWith('.ts')) {
                localPathMap.set(fullPath.slice(0, -3), target.runtimeUrl);
            }
        }
    }
    const matchLocalPath = (candidate: string): string | null => {
        const base = normalizeModulePath(candidate.split('?', 1)[0] ?? candidate);
        return localPathMap.get(base) ?? null;
    };
    const resolveLocalTarget = (source: string, importer?: string): string | null => {
        if (source.startsWith('@/')) {
            return matchLocalPath(resolve(projectRoot, source.slice(2)));
        }
        if (source.startsWith('.') && importer && !importer.startsWith('\0')) {
            const importerPath = importer.split('?', 1)[0] ?? importer;
            return matchLocalPath(resolve(importerPath, '..', source));
        }
        if (source.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(source)) {
            return matchLocalPath(source);
        }
        return null;
    };
    return {
        name: 'fluentread-extension-shared-content-bridge',
        enforce: 'pre' as const,
        resolveId(source: string, importer?: string) {
            const direct = exactSourceMap.get(source);
            if (direct) return {id: direct, external: 'absolute' as const};
            const local = resolveLocalTarget(source, importer);
            if (local) return {id: local, external: 'absolute' as const};
            return null;
        },
        transform: {
            filter: {id: /(?:[\\/]src[\\/]services[\\/]config[\\/]store\.ts|[\\/]src[\\/]core[\\/]i18n[\\/]index\.ts)$/u},
            handler(code: string, id: string) {
                const cleanId = id.split('?', 1)[0] ?? id;
                if (CORE_I18N_INDEX_PATTERN.test(cleanId) && code.includes(CORE_I18N_STAR_REEXPORT)) {
                    return {code: code.replace(CORE_I18N_STAR_REEXPORT, CORE_I18N_NAMED_REEXPORT), map: null};
                }
                return transformSharedRealmConfigStore(code, id);
            },
        },
    };
}

export function extendExtensionSharedContentBridgeConfig(
    entrypoints: readonly {type: string; name?: string; options?: unknown}[],
    viteConfig: {plugins?: unknown[]},
): void {
    const isModuleBackgroundOnly = entrypoints.length > 0 && entrypoints.every(isModuleBackgroundEntrypoint);
    if (!hasExtensionUiPages(entrypoints) && !isModuleBackgroundOnly) return;
    viteConfig.plugins = [extensionSharedContentBridgePlugin(), ...(viteConfig.plugins ?? [])];
}

/**
 * 将四个重型内容脚本（顶层网页、受限子 frame、网易邮箱、视频字幕子 frame）合并为单次 ESM 构建，
 * 共享 Vue / 翻译核心 / i18n / 配置等 chunk，并各自生成轻量 classic 加载器保持原有清单与隔离世界入口。
 */
export function groupContentScriptRuntimes(groups: EntrypointGroup[]): void {
    const runtimes = groups.filter((group): group is Entrypoint =>
        !Array.isArray(group) && group.type === 'content-script' && SHARED_CONTENT_SCRIPT_NAMES.has(group.name));
    if (runtimes.length < 2) return;
    const index = groups.indexOf(runtimes[0]);
    for (const runtime of runtimes) groups.splice(groups.indexOf(runtime), 1);
    groups.splice(index, 0, runtimes);
}

export interface SharedContentScriptEntry {
    readonly type: string;
    readonly name: string;
    readonly inputPath?: string;
    readonly options?: object;
}

interface SharedContentBundleChunk {
    readonly type: 'chunk';
    readonly fileName: string;
    code?: string;
    readonly imports?: readonly string[];
    readonly dynamicImports?: readonly string[];
    readonly viteMetadata?: {readonly importedCss?: Set<string>};
}

interface SharedContentBundleAsset {
    readonly type: 'asset';
    readonly fileName: string;
    readonly source: string | Uint8Array;
}

type SharedContentBundleItem = SharedContentBundleChunk | SharedContentBundleAsset;

function normalizeModulePath(value: string): string {
    return value.replaceAll('\\', '/');
}

function serializeLazyCssLiteral(value: string): string {
    return JSON.stringify(value)
        .replace(/\u2028/gu, '\\u2028')
        .replace(/\u2029/gu, '\\u2029');
}

const CONTENT_RUNTIME_DYNAMIC_IMPORT_PATTERN = /\bimport\((['"`])(\.\/runtime-[^'"`\s]+\.js)\1\)(\.then\((?:[A-Za-z_$][\w$]*=>[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*|\([A-Za-z_$][\w$]*\)=>[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*)\))?/u;

function injectContentRuntimeRetryImporter(code: string): string {
    const match = CONTENT_RUNTIME_DYNAMIC_IMPORT_PATTERN.exec(code);
    if (!match) return code;
    const specifier = match[2]!;
    const thenSuffix = match[3] ?? '';
    return `${code}\n;globalThis.__FLUENTREAD_IMPORT_CONTENT_RUNTIME__=(q)=>import(${JSON.stringify(specifier)}+q)${thenSuffix};\n`;
}

function buildClassicContentScriptLoader(
    name: string,
    esmEntryPath: string,
    isProduction: boolean,
    hasEntryCss = true,
): string {
    const esmLiteral = JSON.stringify(esmEntryPath);
    const guardRuntime = 'let r,id;try{r=(typeof browser!=="undefined"?browser:chrome)?.runtime;id=r?.id;}catch{}if(!id)return;';
    const docGuard = name === 'content'
        ? 'try{if(typeof document!=="undefined"&&document){const t=typeof document.contentType==="string"?document.contentType:"",m=t.split(";",1)[0].trim().toLowerCase(),n=document.documentElement?.namespaceURI;if(m?!["text/html","application/xhtml+xml","application/pdf","text/plain"].includes(m):Boolean(n&&n!=="http://www.w3.org/1999/xhtml"))return;}}catch{}'
        : '';
    const mailProtocolGuard = '/^(?:imap|mailbox|imap-message|mailbox-message|news|snews|nntp|file):$/i';
    const loadEsm = `let b;try{b=r.getURL(${esmLiteral});}catch{return;}let ul=false;const onHide=e=>{if(e?.isTrusted)ul=true;},offHide=()=>{try{globalThis.removeEventListener?.("pagehide",onHide);}catch{}},ignore=()=>{try{return ul||!r?.id||(globalThis.location?.origin==="null"&&!${mailProtocolGuard}.test(globalThis.location?.protocol||""));}catch{return true;}},isModErr=e=>e?.name==="TypeError"&&/importing a module script failed|failed to fetch dynamically imported module|error loading dynamically imported module/i.test(String(e?.message||"")),loadMod=(u,n)=>import(u).catch(e=>{if(ignore())return null;if(n<2&&isModErr(e)){const d=n===0?50:250,wt=typeof setTimeout==="function"?new Promise(k=>setTimeout(k,d)):Promise.resolve();return wt.then(()=>ignore()?null:loadMod(\`\${b}\${b.includes("?")?"&":"?"}fr_retry=\${n+1}\`,n+1));}throw e;});try{globalThis.addEventListener?.("pagehide",onHide,{once:true});}catch{}void loadMod(b,0).then(m=>{if(!m||ignore())return;if(typeof m?.__fluentReadBoot!=="function")throw new Error("Missing __fluentReadBoot");return m.__fluentReadBoot();}).catch(e=>{if(ignore())return;throw e;}).finally(offHide);`;
    if (SHADOW_UI_CONTENT_SCRIPT_NAMES.has(name)) {
        const cssLiteral = JSON.stringify(`/content-scripts/${name}.css`);
        const warnFn = isProduction ? '()=>{}' : 'console.warn.bind(console)';
        const loadCssFn = hasEntryCss
            ? `(()=>{let p,c;return()=>{try{if(!r?.id)return Promise.resolve("");}catch{return Promise.resolve("");}return c?Promise.resolve(c):p||(p=(async()=>{let u="";try{if(!r?.id)return"";u=r.getURL(${cssLiteral});const res=await fetch(u);if(!res.ok)throw new Error(\`HTTP \${res.status}\`);const t=await res.text();if(t)c=t;return t;}catch(e){let a=false;try{a=Boolean(r?.id);}catch{}if(a&&typeof r?.sendMessage==="function"){try{const bg=await r.sendMessage({type:"loadContentUiCss",path:${cssLiteral}});if(bg?.success&&typeof bg.css==="string"&&bg.css){c=bg.css;return bg.css;}}catch{}}if(a)w(\`Failed to load styles @ \${u}\`,e);return"";}})().finally(()=>{p=undefined;}));};})()`
            : '()=>Promise.resolve("")';
        return `(()=>{${guardRuntime}${docGuard}const w=${warnFn};(globalThis.__FLUENTREAD_CONTENT_UI_CSS__??={})[${JSON.stringify(name)}]={reset:"/* WXT Shadow Root Reset */ :host{all:initial !important;}",loadCss:${loadCssFn}};${loadEsm}})();\n`;
    }
    return `(()=>{${guardRuntime}${docGuard}${loadEsm}})();\n`;
}

function collectReachableChunkCss(
    entryFileName: string,
    chunks: ReadonlyMap<string, SharedContentBundleChunk>,
    includeDynamic = true,
): string[] {
    const visited = new Set<string>();
    const collected: string[] = [];
    const seenCss = new Set<string>();
    const visit = (fileName: string): void => {
        if (visited.has(fileName)) return;
        visited.add(fileName);
        const chunk = chunks.get(fileName);
        if (!chunk) return;
        for (const imported of chunk.imports ?? []) visit(imported);
        if (includeDynamic) {
            for (const dynamicImport of chunk.dynamicImports ?? []) visit(dynamicImport);
        }
        for (const cssFile of chunk.viteMetadata?.importedCss ?? []) {
            if (!seenCss.has(cssFile)) {
                seenCss.add(cssFile);
                collected.push(cssFile);
            }
        }
    };
    visit(entryFileName);
    return collected;
}

const WXT_SHADOW_ROOT_ENTRY_CSS_BLOCK = [
    '\tif (ctx.options?.cssInjectionMode === "ui") {',
    '\t\tconst entryCss = await loadCss();',
    '\t\tcss.push(entryCss.replaceAll(":root", ":host"));',
    '\t}',
    '\tconst { shadowCss, documentCss } = splitShadowRootCss(css.join("\\n").trim());',
    '\tconst { isolatedElement: uiContainer, parentElement: shadowHost, shadow } = await createIsolatedElement({',
    '\t\tname: options.name,',
    '\t\tcss: { textContent: shadowCss },',
    '\t\tmode: options.mode ?? "open",',
    '\t\tisolateEvents: options.isolateEvents',
    '\t});',
].join('\n');

const WXT_SHADOW_ROOT_POOLED_ENTRY_CSS_BLOCK = [
    '\tlet __frPooledSheet = null;',
    '\tlet __frPooledShadowCss = "";',
    '\tlet __frEntryDocumentCss = "";',
    '\tconst __frLazySheets = [];',
    '\tif (ctx.options?.cssInjectionMode === "ui") {',
    '\t\tconst __frCanAdopt = typeof CSSStyleSheet === "function" && "replaceSync" in CSSStyleSheet.prototype;',
    '\t\tconst entryCss = await (__frEntryUi ? __frEntryUi.loadCss() : loadCss(ctx?.contentScriptName));',
    '\t\tif (entryCss) {',
    '\t\t\tif (__frCanAdopt) {',
    '\t\t\t\tconst __frCache = globalThis.__FLUENTREAD_SHARED_ENTRY_CSS__ ??= new Map();',
    '\t\t\t\tconst __frKey = ctx?.contentScriptName ?? "";',
    '\t\t\t\tlet __frParsed = __frCache.get(__frKey);',
    '\t\t\t\tif (!__frParsed || __frParsed.raw !== entryCss || __frParsed.ctor !== CSSStyleSheet) {',
    '\t\t\t\t\tconst __frSplit = splitShadowRootCss(entryCss.replaceAll(":root", ":host"));',
    '\t\t\t\t\tlet __frSheet = null;',
    '\t\t\t\t\ttry {',
    '\t\t\t\t\t\t__frSheet = new CSSStyleSheet();',
    '\t\t\t\t\t\t__frSheet.replaceSync(__frSplit.shadowCss);',
    '\t\t\t\t\t} catch { __frSheet = null; }',
    '\t\t\t\t\t__frParsed = { raw: entryCss, ctor: CSSStyleSheet, sheet: __frSheet, shadowCss: __frSplit.shadowCss, documentCss: __frSplit.documentCss };',
    '\t\t\t\t\t__frCache.set(__frKey, __frParsed);',
    '\t\t\t\t}',
    '\t\t\t\tif (__frParsed.sheet) {',
    '\t\t\t\t\t__frPooledSheet = __frParsed.sheet;',
    '\t\t\t\t\t__frPooledShadowCss = __frParsed.shadowCss;',
    '\t\t\t\t\t__frEntryDocumentCss = __frParsed.documentCss;',
    '\t\t\t\t} else { css.push(__frParsed.shadowCss); __frEntryDocumentCss = __frParsed.documentCss; }',
    '\t\t\t} else { css.push(entryCss.replaceAll(":root", ":host")); }',
    '\t\t}',
    '\t\tconst __frLazyMap = globalThis.__FLUENTREAD_LAZY_CSS__;',
    '\t\tif (__frLazyMap && __frLazyMap.size > 0) {',
    '\t\t\tconst __frLazyCache = globalThis.__FLUENTREAD_LAZY_CSS_CACHE__ ??= new Map();',
    '\t\t\tfor (const [__frLazyKey, __frLazyRaw] of __frLazyMap) {',
    '\t\t\t\tif (!__frLazyRaw) continue;',
    '\t\t\t\tif (__frCanAdopt) {',
    '\t\t\t\t\tlet __frLazyParsed = __frLazyCache.get(__frLazyKey);',
    '\t\t\t\t\tif (!__frLazyParsed || __frLazyParsed.raw !== __frLazyRaw || __frLazyParsed.ctor !== CSSStyleSheet) {',
    '\t\t\t\t\t\tconst __frLazySplit = splitShadowRootCss(__frLazyRaw.replaceAll(":root", ":host"));',
    '\t\t\t\t\t\tlet __frLazySheet = null;',
    '\t\t\t\t\t\ttry {',
    '\t\t\t\t\t\t\t__frLazySheet = new CSSStyleSheet();',
    '\t\t\t\t\t\t\t__frLazySheet.replaceSync(__frLazySplit.shadowCss);',
    '\t\t\t\t\t\t} catch { __frLazySheet = null; }',
    '\t\t\t\t\t\t__frLazyParsed = { raw: __frLazyRaw, ctor: CSSStyleSheet, sheet: __frLazySheet, shadowCss: __frLazySplit.shadowCss, documentCss: __frLazySplit.documentCss };',
    '\t\t\t\t\t\t__frLazyCache.set(__frLazyKey, __frLazyParsed);',
    '\t\t\t\t\t}',
    '\t\t\t\t\tif (__frLazyParsed.sheet) __frLazySheets.push(__frLazyParsed);',
    '\t\t\t\t\telse if (__frLazyParsed.shadowCss) css.push(__frLazyParsed.shadowCss);',
    '\t\t\t\t\tif (__frLazyParsed.documentCss) __frEntryDocumentCss = __frEntryDocumentCss ? `${__frEntryDocumentCss}\\n${__frLazyParsed.documentCss}` : __frLazyParsed.documentCss;',
    '\t\t\t\t} else { css.push(__frLazyRaw.replaceAll(":root", ":host")); }',
    '\t\t\t}',
    '\t\t}',
    '\t}',
    '\tconst { shadowCss, documentCss: __frLocalDocCss } = splitShadowRootCss(css.join("\\n").trim());',
    '\tconst documentCss = [__frLocalDocCss, __frEntryDocumentCss].filter(Boolean).join("\\n");',
    '\tconst { isolatedElement: uiContainer, parentElement: shadowHost, shadow } = await createIsolatedElement({',
    '\t\tname: options.name,',
    '\t\tcss: { textContent: shadowCss },',
    '\t\tmode: options.mode ?? "open",',
    '\t\tisolateEvents: options.isolateEvents',
    '\t});',
    '\tif (__frPooledSheet || __frLazySheets.length > 0) {',
    '\t\tconst __frAdopt = [];',
    '\t\tconst __frFb = [];',
    '\t\tif (__frPooledSheet) { __frAdopt.push(__frPooledSheet); if (__frPooledShadowCss) __frFb.push(__frPooledShadowCss); }',
    '\t\tfor (const __frItem of __frLazySheets) { __frAdopt.push(__frItem.sheet); if (__frItem.shadowCss) __frFb.push(__frItem.shadowCss); }',
    '\t\ttry { shadow.adoptedStyleSheets = [...shadow.adoptedStyleSheets, ...__frAdopt]; }',
    '\t\tcatch { const __frText = __frFb.join("\\n"); if (__frText) { const __frFallback = document.createElement("style"); __frFallback.textContent = __frText; shadow.append(__frFallback); } }',
    '\t}',
].join('\n');

function transformWxtShadowRootEntryCss(
    code: string,
    resetLine: string,
    loadCallLine: string,
    loadDeclPattern: RegExp,
): string {
    let transformed = code.replace(
        resetLine,
        'const __frEntryUi = globalThis.__FLUENTREAD_CONTENT_UI_CSS__?.[ctx?.contentScriptName];\n\t'
        + 'if (!options.inheritStyles) css.push(__frEntryUi?.reset ?? `/* WXT Shadow Root Reset */ :host{all:initial !important;}`);',
    );
    if (transformed.includes(WXT_SHADOW_ROOT_ENTRY_CSS_BLOCK)) {
        transformed = transformed.replace(WXT_SHADOW_ROOT_ENTRY_CSS_BLOCK, WXT_SHADOW_ROOT_POOLED_ENTRY_CSS_BLOCK);
    } else {
        transformed = transformed.replace(
            loadCallLine,
            'const entryCss = await (__frEntryUi ? __frEntryUi.loadCss() : loadCss(ctx?.contentScriptName));',
        );
    }
    return transformed.replace(
        loadDeclPattern,
        'async function loadCss(entryName = import.meta.env.ENTRYPOINT) {\n\tconst url = browser.runtime.getURL(`/content-scripts/${entryName}.css`);',
    );
}

/**
 * 为共享 ESM 内容脚本构建组修复多入口 ENTRYPOINT 标识、Shadow UI 样式路由，
 * 并在 generateBundle 后置阶段按各入口依赖图重建原始 `content-scripts/<name>.css` 与轻量 classic 加载器。
 */
export function sharedContentScriptBuildPlugin(
    entrypoints: readonly SharedContentScriptEntry[],
    isProduction = true,
) {
    const inputPathToName = new Map<string, string>();
    for (const entrypoint of entrypoints) {
        if (typeof entrypoint.inputPath === 'string') {
            inputPathToName.set(normalizeModulePath(entrypoint.inputPath), entrypoint.name);
        }
    }
    const resetLine = 'if (!options.inheritStyles) css.push(`/* WXT Shadow Root Reset */ :host{all:initial !important;}`);';
    const loadCallLine = 'const entryCss = await loadCss();';
    const loadDeclPattern = /async function loadCss\(\)\s*\{\s*const url = browser\.runtime\.getURL\(`\/content-scripts\/\$\{import\.meta\.env\.ENTRYPOINT\}\.css`\);/u;
    const virtualIifeStart = 'const result = (async () => {';
    const virtualInitPlugins = 'initPlugins();';
    const virtualIifeEnd = '})();';
    const virtualDefaultExport = 'export { result as default };';
    const customEventSuper = 'super(WxtLocationChangeEvent.EVENT_NAME, {});';
    const customEventCtor = 'constructor(newUrl, oldUrl) {';
    const uniqueEventDeclPattern = /function getUniqueEventName\(eventName\)\s*\{\s*return `\$\{browser\?\.runtime\?\.id\}:\$\{import\.meta\.env\.ENTRYPOINT\}:\$\{eventName\}`;\s*\}/u;
    const ctxAddListenerCall = 'type.startsWith("wxt:") ? getUniqueEventName(type) : type';
    const ctxStopOldPattern = /stopOldScripts\(\)\s*\{\s*document\.dispatchEvent\(new CustomEvent\(ContentScriptContext\.SCRIPT_STARTED_MESSAGE_TYPE,([\s\S]*?)type:\s*ContentScriptContext\.SCRIPT_STARTED_MESSAGE_TYPE,/u;
    const ctxListenNewerPattern = /listenForNewerScripts\(\)\s*\{\s*const cb = \(event\) => \{([\s\S]*?)document\.addEventListener\(ContentScriptContext\.SCRIPT_STARTED_MESSAGE_TYPE, cb\);\s*this\.onInvalidated\(\(\) => document\.removeEventListener\(ContentScriptContext\.SCRIPT_STARTED_MESSAGE_TYPE, cb\)\);\s*\}/u;
    const locationWatcherEvent = 'new WxtLocationChangeEvent(newUrl, lastUrl)';

    return {
        name: 'fluentread-shared-content-scripts',
        resolveId: {
            order: 'pre' as const,
            handler(source: string) {
                if (source === CONTENT_PRELOAD_HELPER_ID || source === UNPREFIXED_CONTENT_PRELOAD_HELPER_ID) {
                    return CONTENT_PRELOAD_HELPER_ID;
                }
                if (SHARED_CONTENT_BRIDGE_BY_VIRTUAL_ID.has(source)) {
                    return source;
                }
                return null;
            },
        },
        load: {
            order: 'pre' as const,
            handler(id: string) {
                if (id === CONTENT_PRELOAD_HELPER_ID || id === UNPREFIXED_CONTENT_PRELOAD_HELPER_ID) {
                    return CONTENT_SAFE_PRELOAD_HELPER_CODE;
                }
                const sharedTarget = SHARED_CONTENT_BRIDGE_BY_VIRTUAL_ID.get(id);
                if (sharedTarget) {
                    return sharedTarget.exportCode;
                }
                return null;
            },
        },
        transform: {
            order: 'pre' as const,
            handler(code: string, id: string) {
                if (id.startsWith(VIRTUAL_ISOLATED_CS_PREFIX)) {
                    const inputPath = normalizeModulePath(id.slice(VIRTUAL_ISOLATED_CS_PREFIX.length));
                    const entryName = inputPathToName.get(inputPath);
                    if (!entryName) return null;
                    if (!code.includes('import.meta.env.ENTRYPOINT')
                        || !code.includes(virtualIifeStart)
                        || !code.includes(virtualInitPlugins)
                        || !code.includes(virtualIifeEnd)
                        || !code.includes(virtualDefaultExport)) {
                        throw new Error('WXT content-script-isolated-world-entrypoint.mjs 结构已变化，无法安全生成可重入启动入口');
                    }
                    const transformed = code
                        .replaceAll('import.meta.env.ENTRYPOINT', JSON.stringify(entryName))
                        .replace(virtualIifeStart, 'let __frPluginsInitialized = false;\nexport async function __fluentReadBoot() {')
                        .replace(virtualInitPlugins, 'if (!__frPluginsInitialized) { __frPluginsInitialized = true; initPlugins(); }')
                        .replace(virtualIifeEnd, '}')
                        .replace(virtualDefaultExport, 'export default __fluentReadBoot;');
                    return {code: transformed, map: null};
                }
                const cleanId = id.split('?', 1)[0] ?? id;
                const sharedStore = transformSharedRealmConfigStore(code, cleanId);
                if (sharedStore) return sharedStore;
                const wxtBrowserImport = 'import { browser } from "wxt/browser";';
                const nativeRuntimeIdExpr = '(typeof browser !== "undefined" ? browser : globalThis.chrome)?.runtime?.id';
                if (WXT_CUSTOM_EVENTS_MODULE.test(cleanId)) {
                    if (!code.includes(wxtBrowserImport) || !code.includes(customEventCtor) || !code.includes(customEventSuper) || !uniqueEventDeclPattern.test(code)) {
                        throw new Error('WXT custom-events.mjs 结构已变化，无法安全修复共享内容脚本事件命名空间');
                    }
                    const transformed = code
                        .replace(wxtBrowserImport, '')
                        .replace(customEventCtor, 'constructor(newUrl, oldUrl, contentScriptName) {')
                        .replace(
                            customEventSuper,
                            'super(contentScriptName ? getUniqueEventName("wxt:locationchange", contentScriptName) : WxtLocationChangeEvent.EVENT_NAME, {});',
                        )
                        .replace(
                            uniqueEventDeclPattern,
                            `function getUniqueEventName(eventName, contentScriptName = "content") {\n\treturn \`\${${nativeRuntimeIdExpr}}:\${contentScriptName}:\${eventName}\`;\n}`,
                        );
                    return {code: transformed, map: null};
                }
                if (WXT_CONTENT_SCRIPT_CONTEXT_MODULE.test(cleanId)) {
                    if (!code.includes(wxtBrowserImport) || !code.includes('browser.runtime?.id') || !code.includes(ctxAddListenerCall) || !ctxStopOldPattern.test(code) || !ctxListenNewerPattern.test(code)) {
                        throw new Error('WXT content-script-context.mjs 结构已变化，无法安全修复共享内容脚本上下文事件命名空间');
                    }
                    const transformed = code
                        .replace(wxtBrowserImport, '')
                        .replace('browser.runtime?.id', nativeRuntimeIdExpr)
                        .replace(ctxAddListenerCall, 'type.startsWith("wxt:") ? getUniqueEventName(type, this.contentScriptName) : type')
                        .replace(
                            ctxStopOldPattern,
                            'stopOldScripts() {\n\t\tconst __frStartedType = getUniqueEventName("wxt:content-script-started", this.contentScriptName);\n\t\tdocument.dispatchEvent(new CustomEvent(__frStartedType,$1type: __frStartedType,',
                        )
                        .replace(
                            ctxListenNewerPattern,
                            'listenForNewerScripts() {\n\t\tconst __frStartedType = getUniqueEventName("wxt:content-script-started", this.contentScriptName);\n\t\tconst cb = (event) => {$1document.addEventListener(__frStartedType, cb);\n\t\tthis.onInvalidated(() => document.removeEventListener(__frStartedType, cb));\n\t}',
                        );
                    return {code: transformed, map: null};
                }
                if (WXT_LOCATION_WATCHER_MODULE.test(cleanId)) {
                    if (!code.includes(locationWatcherEvent)) {
                        throw new Error('WXT location-watcher.mjs 结构已变化，无法安全透传共享内容脚本名称');
                    }
                    return {
                        code: code.replaceAll(locationWatcherEvent, 'new WxtLocationChangeEvent(newUrl, lastUrl, ctx.contentScriptName)'),
                        map: null,
                    };
                }
                if (!WXT_SHADOW_ROOT_MODULE.test(cleanId)) return null;
                if (!code.includes(resetLine) || !code.includes(loadCallLine) || !loadDeclPattern.test(code)) {
                    throw new Error('WXT shadow-root.mjs 结构已变化，无法安全适配共享内容脚本样式加载器');
                }
                return {
                    code: transformWxtShadowRootEntryCss(code, resetLine, loadCallLine, loadDeclPattern),
                    map: null,
                };
            },
        },
        generateBundle: {
            order: 'post' as const,
            handler(
                this: {emitFile: (file: {type: 'asset'; fileName: string; source: string}) => void},
                _options: unknown,
                bundle: Record<string, SharedContentBundleItem>,
            ) {
                const chunks = new Map<string, SharedContentBundleChunk>();
                const intermediateCss = new Map<string, string>();
                for (const [fileName, item] of Object.entries(bundle)) {
                    if (item.type === 'chunk') {
                        if (/^content-scripts\/chunks\/domain-parser/u.test(fileName)) {
                            throw new Error(`内容脚本构建组禁止生成重复 domain-parser 分块：${fileName}`);
                        }
                        chunks.set(fileName, item);
                    } else if (item.type === 'asset' && fileName.endsWith('.css')) {
                        const text = typeof item.source === 'string'
                            ? item.source
                            : Buffer.from(item.source).toString('utf8');
                        intermediateCss.set(fileName, text);
                    }
                }
                const staticEmittedCss = new Set<string>();
                for (const entrypoint of entrypoints) {
                    const esmFileName = `content-scripts/chunks/${entrypoint.name}.esm.js`;
                    if (!chunks.has(esmFileName)) {
                        throw new Error(`共享内容脚本 ESM 入口缺失：${esmFileName}`);
                    }
                    const cssInjectionMode = (entrypoint.options as {cssInjectionMode?: unknown} | undefined)?.cssInjectionMode;
                    let hasEntryCss = false;
                    if (cssInjectionMode === 'ui') {
                        // supportedFrame 由 edX 课程面板按固定 URL 读取动态合并样式；content 与 neteaseMailFrame 仅保留静态可达样式。
                        const includeDynamic = entrypoint.name === 'supportedFrame';
                        const cssFiles = collectReachableChunkCss(esmFileName, chunks, includeDynamic);
                        if (!includeDynamic) {
                            for (const cssFile of cssFiles) staticEmittedCss.add(cssFile);
                        }
                        const combinedCss = cssFiles
                            .map((cssFile) => intermediateCss.get(cssFile) ?? '')
                            .filter((part) => part.length > 0)
                            .join('\n');
                        if (combinedCss.length > 0) {
                            hasEntryCss = true;
                            this.emitFile({
                                type: 'asset',
                                fileName: `content-scripts/${entrypoint.name}.css`,
                                source: combinedCss,
                            });
                        }
                    }
                    this.emitFile({
                        type: 'asset',
                        fileName: `content-scripts/${entrypoint.name}.js`,
                        source: buildClassicContentScriptLoader(entrypoint.name, esmFileName, isProduction, hasEntryCss),
                    });
                }
                // 清除残留的 __vite__mapDeps CSS 路径引用（须在写入懒加载样式注册表之前执行，避免误清空键名）。
                if (intermediateCss.size > 0) {
                    for (const chunk of chunks.values()) {
                        if (typeof chunk.code !== 'string' || !chunk.code.includes('assets/cs-')) continue;
                        let nextCode = chunk.code;
                        for (const cssFile of intermediateCss.keys()) {
                            nextCode = nextCode
                                .replaceAll(`"${cssFile}"`, '""')
                                .replaceAll(`'${cssFile}'`, "''")
                                .replaceAll(`\`${cssFile}\``, '``');
                        }
                        chunk.code = nextCode;
                    }
                }
                // 动态导入分块的样式不再并入单一大 content.css，改为随对应分块按需执行时以唯一短键自注册，避免扩展外暴露 assets/*.css。
                for (const chunk of chunks.values()) {
                    if (typeof chunk.code !== 'string') continue;
                    const lazyCssEntries: string[] = [];
                    for (const cssFile of chunk.viteMetadata?.importedCss ?? []) {
                        if (staticEmittedCss.has(cssFile)) continue;
                        const cssText = intermediateCss.get(cssFile);
                        if (cssText) {
                            const lazyKey = cssFile.replace(/^assets\/cs-/u, '');
                            lazyCssEntries.push(`.set(${JSON.stringify(lazyKey)},${serializeLazyCssLiteral(cssText)})`);
                        }
                    }
                    if (lazyCssEntries.length > 0) {
                        chunk.code = `${chunk.code}\n;(globalThis.__FLUENTREAD_LAZY_CSS__??=new Map())${lazyCssEntries.join('')};\n`;
                    }
                }
                const contentEsmChunk = chunks.get('content-scripts/chunks/content.esm.js');
                if (contentEsmChunk && typeof contentEsmChunk.code === 'string') {
                    contentEsmChunk.code = injectContentRuntimeRetryImporter(contentEsmChunk.code);
                }
                // 全部静态样式已按入口输出，动态样式已随所属分块自注册，清空中间 CSS 资产及元数据引用。
                for (const chunk of chunks.values()) chunk.viteMetadata?.importedCss?.clear();
                for (const cssFile of intermediateCss.keys()) {
                    delete bundle[cssFile];
                }
            },
        },
    };
}

/** 配置共享内容脚本 ESM 组的独立 chunk 目录、禁用宿主文档 modulePreload 并挂载加载器生成插件。 */
export function configureSharedContentScriptBuild(
    entrypoints: readonly SharedContentScriptEntry[],
    config: InlineConfig,
    isProduction = config.mode === 'production',
): void {
    if (!isSharedContentScriptGroup(entrypoints)) return;
    const build = config.build ??= {};
    build.modulePreload = false;
    build.chunkSizeWarningLimit ??= 1250;
    const applyOutput = (container: {output?: unknown; preserveEntrySignatures?: unknown; input?: unknown}): void => {
        container.preserveEntrySignatures = 'allow-extension';
        if (container.input && typeof container.input === 'object' && !Array.isArray(container.input)) {
            const inputRecord = container.input as Record<string, string>;
            for (const target of SHARED_CONTENT_BRIDGE_TARGETS) {
                if (!(target.entryName in inputRecord)) {
                    inputRecord[target.entryName] = target.virtualId;
                }
            }
        }
        const output = container.output ??= {};
        for (const target of (Array.isArray(output) ? output : [output]) as Record<string, unknown>[]) {
            target.entryFileNames = 'content-scripts/chunks/[name].esm.js';
            target.chunkFileNames = 'content-scripts/chunks/[name]-[hash].js';
            target.assetFileNames = 'assets/cs-[name]-[hash].[ext]';
            if (target.codeSplitting === undefined && target.manualChunks === undefined) {
                target.codeSplitting = {
                    groups: [
                        // 必须关闭 includeDependenciesRecursively：防止上层域块反向吞并 cs-shared-core，同时防止 cs-shared-core 误吞更低优先级的叶块（如 cs-html-entities / cs-defuddle）。
                        {name: 'cs-site-adaptation', priority: 42, includeDependenciesRecursively: false, test: SHARED_SITE_ADAPTATION_CHUNK_PATTERN},
                        {name: 'cs-translation-dom', priority: 41, includeDependenciesRecursively: false, test: SHARED_TRANSLATION_DOM_CHUNK_PATTERN},
                        {name: 'cs-lang-detect', priority: 40, includeDependenciesRecursively: false, test: SHARED_LANG_DETECT_CHUNK_PATTERN},
                        {name: 'cs-highlight', priority: 40, includeDependenciesRecursively: false, test: SHARED_HIGHLIGHT_CHUNK_PATTERN},
                        {name: 'cs-feature-domains', priority: 40, includeDependenciesRecursively: false, test: SHARED_FEATURE_DOMAINS_CHUNK_PATTERN},
                        {name: 'cs-services-core', priority: 39, includeDependenciesRecursively: false, test: SHARED_SERVICES_CORE_CHUNK_PATTERN},
                        {name: 'cs-config-runtime', priority: 38, includeDependenciesRecursively: false, test: SHARED_CONFIG_RUNTIME_CHUNK_PATTERN},
                        {name: 'cs-text-processing', priority: 37, includeDependenciesRecursively: false, test: SHARED_TEXT_PROCESSING_CHUNK_PATTERN},
                        {name: 'cs-ui-primitives', priority: 36, includeDependenciesRecursively: false, test: SHARED_UI_PRIMITIVES_CHUNK_PATTERN},
                        {name: 'cs-shared-core', priority: 35, includeDependenciesRecursively: false, test: SHARED_CORE_CHUNK_PATTERN},
                        {name: 'vue-runtime', priority: 30, test: /(?:[\\/]node_modules[\\/](?:@vue[\\/](?:reactivity|runtime-core|runtime-dom|shared)|vue)[\\/]|[\\/]src[\\/]ui[\\/]i18n[\\/]legacyDom(?:\.[jt]s)?$)/u},
                        {name: 'cs-html-entities', priority: 30, test: /(?:[\\/]node_modules[\\/]entities[\\/]|fluentread-entities-slim|[\\/]src[\\/]shared[\\/]text[\\/]htmlEntities(?:\.[jt]s)?$)/u},
                        {name: 'cs-service-brand-icons', priority: 29, test: /[\\/]src[\\/]ui[\\/]assets[\\/]serviceBrand(?:Icons(?:\.[jt]s)?|Paths\.json)$/u},
                        {name: 'cs-mathml', priority: 29, test: /[\\/]node_modules[\\/]mathml-to-latex[\\/]/u},
                        {name: 'cs-markdown', priority: 28, test: /(?:[\\/]node_modules[\\/]turndown[\\/]|[\\/]src[\\/]services[\\/]translation[\\/]context[\\/]markdown(?:\.[jt]s)?$)/u},
                        {name: 'cs-defuddle', priority: 28, test: /[\\/]node_modules[\\/]defuddle[\\/]/u},
                    ],
                };
            }
        }
    };
    const buildRecord = build as Record<string, {output?: unknown; input?: unknown} | undefined>;
    if (buildRecord.rollupOptions) applyOutput(buildRecord.rollupOptions);
    applyOutput(build.rolldownOptions ??= {});
    config.plugins = [...(config.plugins ?? []), sharedContentScriptBuildPlugin(entrypoints, isProduction)];
}

const POPUP_CRAFT_SKIN_SECTION_HEADER = /\/\*\s*={10,}\r?\n\s*\d+\.\s+[^\r\n]*?\(([a-z0-9-]+)\)[^\r\n]*\r?\n\s*={10,}\s*\*\//gu;

/** 从单一真相源 popup-skins-themes.css 按皮肤 ID 精确切片单套 craft 皮肤 CSS，供 Popup 按需动态加载。 */
export function extractPopupCraftSkinCss(themesCss: string, skinId: string): string | null {
    const matches = [...themesCss.matchAll(POPUP_CRAFT_SKIN_SECTION_HEADER)];
    for (let i = 0; i < matches.length; i += 1) {
        const match = matches[i]!;
        if (match[1] !== skinId) continue;
        const start = match.index!;
        const end = i + 1 < matches.length ? matches[i + 1]!.index! : themesCss.length;
        return themesCss.slice(start, end).trim();
    }
    return null;
}

/** 将 popup-skins-themes.css?skin=<id> 拆分为独立虚拟 CSS 模块，确保 Popup 默认皮肤 0 B、工艺皮肤仅加载单套 ~3–4 KiB。 */
export function popupCraftSkinSplitBuildPlugin(projectRoot = PROJECT_ROOT) {
    const themesPath = normalizeModulePath(resolve(projectRoot, 'src/ui/styles/interface-skins/popup-skins-themes.css'));
    const virtualPrefix = '\0fluentread-popup-craft-skin:';
    let cachedThemesCss: string | null = null;
    const readThemesCss = () => (cachedThemesCss ??= fs.readFileSync(themesPath, 'utf8'));
    return {
        name: 'fluentread-popup-craft-skin-split',
        enforce: 'pre' as const,
        resolveId(source: string) {
            const queryIndex = source.indexOf('?skin=');
            if (queryIndex < 0) return null;
            const filePart = normalizeModulePath(source.slice(0, queryIndex));
            if (!filePart.endsWith('src/ui/styles/interface-skins/popup-skins-themes.css')) return null;
            const skinId = source.slice(queryIndex + '?skin='.length).split('&', 1)[0] ?? '';
            if (!/^[a-z0-9-]+$/u.test(skinId)) return null;
            return `${virtualPrefix}${skinId}.css`;
        },
        load(id: string) {
            if (!id.startsWith(virtualPrefix) || !id.endsWith('.css')) return null;
            const skinId = id.slice(virtualPrefix.length, -'.css'.length);
            const slice = extractPopupCraftSkinCss(readThemesCss(), skinId);
            if (!slice) throw new Error(`Unknown popup craft skin CSS slice: ${skinId}`);
            return slice;
        },
    };
}

export interface ExtensionBackgroundBridgeTarget {
    readonly entryName: string;
    readonly virtualId: string;
    readonly runtimeUrl: string;
    readonly exportCode: string;
    readonly bareSpecifiers: readonly string[];
}

const EXTENSION_BG_BRIDGE_PREFIX = '\0fluentread-bg-bridge:';

/**
 * 扩展同源私有共享库清单（仅保留在 chunks/，不加入 web_accessible_resources）：
 * 由扩展 UI 页面组产出轻量 ESM 门面，Chrome/Edge MV3 ESM background 通过同源绝对路径复用，
 * 消除 tldts（128 KiB）、dexie（96 KiB）与 saxes（27 KiB）在 background.js 与 chunks/ 之间的重复打包。
 */
export const EXTENSION_BACKGROUND_BRIDGE_TARGETS: readonly ExtensionBackgroundBridgeTarget[] = [
    {
        entryName: 'shared-bg-domain-parser',
        virtualId: `${EXTENSION_BG_BRIDGE_PREFIX}domain-parser`,
        runtimeUrl: '/chunks/shared-bg-domain-parser.esm.js',
        exportCode: "export * from 'tldts';\n",
        bareSpecifiers: ['tldts'],
    },
    {
        entryName: 'shared-bg-dexie',
        virtualId: `${EXTENSION_BG_BRIDGE_PREFIX}dexie`,
        runtimeUrl: '/chunks/shared-bg-dexie.esm.js',
        exportCode: "export {default} from 'dexie';\nexport * from 'dexie';\n",
        bareSpecifiers: ['dexie'],
    },
    {
        entryName: 'shared-bg-saxes',
        virtualId: `${EXTENSION_BG_BRIDGE_PREFIX}saxes`,
        runtimeUrl: '/chunks/shared-bg-saxes.esm.js',
        exportCode: "export {SaxesParser, EVENTS} from 'saxes';\n",
        bareSpecifiers: ['saxes'],
    },
];

const EXTENSION_BG_BRIDGE_BY_VIRTUAL_ID = new Map(
    EXTENSION_BACKGROUND_BRIDGE_TARGETS.map((target) => [target.virtualId, target]),
);
const EXTENSION_BG_BRIDGE_ENTRY_NAMES = new Set(
    EXTENSION_BACKGROUND_BRIDGE_TARGETS.map((target) => target.entryName),
);

/** 在扩展 UI 页面构建组中生成 chunks/shared-bg-*.esm.js 虚拟入口模块，供 MV3 ESM background 同源复用。 */
export function extensionBackgroundBridgeProducerPlugin() {
    return {
        name: 'fluentread-extension-bg-bridge-producer',
        enforce: 'pre' as const,
        resolveId(source: string) {
            return EXTENSION_BG_BRIDGE_BY_VIRTUAL_ID.has(source) ? source : null;
        },
        load(id: string) {
            return EXTENSION_BG_BRIDGE_BY_VIRTUAL_ID.get(id)?.exportCode ?? null;
        },
    };
}

/** 在 Chrome/Edge MV3 ESM background 构建组中将共享依赖重定向至 /chunks/shared-bg-*.esm.js。 */
export function extensionBackgroundBridgeConsumerPlugin() {
    const bareMap = new Map<string, string>();
    for (const target of EXTENSION_BACKGROUND_BRIDGE_TARGETS) {
        for (const specifier of target.bareSpecifiers) {
            bareMap.set(specifier, target.runtimeUrl);
        }
    }
    return {
        name: 'fluentread-extension-bg-bridge-consumer',
        enforce: 'pre' as const,
        resolveId(source: string) {
            const target = bareMap.get(source);
            return target ? {id: target, external: 'absolute' as const} : null;
        },
    };
}

/** 仅对独立 MV3 ESM background 构建组启用私有 chunks/ 共享依赖桥接；MV2 classic background 与页面组跳过。 */
export function extendExtensionBackgroundBridgeConfig(
    entrypoints: readonly {type: string; name?: string; options?: unknown}[],
    viteConfig: {plugins?: unknown[]},
): void {
    const isModuleBackgroundOnly = entrypoints.length > 0 && entrypoints.every(isModuleBackgroundEntrypoint);
    if (!isModuleBackgroundOnly) return;
    viteConfig.plugins = [extensionBackgroundBridgeConsumerPlugin(), ...(viteConfig.plugins ?? [])];
}

/** 判断分组列表是否包含独立的 MV3 ESM background 构建组。 */
export function hasModuleBackgroundGroup(groups: readonly EntrypointGroup[]): boolean {
    return groups.some((group) =>
        Array.isArray(group) && group.length > 0 && group.every(isModuleBackgroundEntrypoint));
}

/** 在生产构建的扩展 UI HTML 产物中移除注释（保留源文件 `@file` 头注释），减少首屏 HTML 解析字节。 */
export function stripExtensionHtmlCommentsBuildPlugin() {
    return {
        name: 'fluentread-strip-extension-html-comments',
        transformIndexHtml: {
            order: 'post' as const,
            handler(html: string): string {
                return html.replace(/<!--[\s\S]*?-->\s*/gu, '');
            },
        },
    };
}

/** 页面与合并后的模块 Worker 共用的框架、域名数据、简体中文目录与按域合并块，大幅减少碎片 chunk 与 ZIP 目录开销。 */
export function configureExtensionUiChunks(
    entrypoints: readonly {type: string; name?: string}[],
    config: InlineConfig,
    options: {enableModuleBackgroundBridge?: boolean} = {},
): void {
    if (!hasExtensionUiPages(entrypoints) || config.build?.lib) return;
    const enableBgBridge = options.enableModuleBackgroundBridge === true;
    const isProduction = config.mode === 'production';
    config.plugins = [
        popupCraftSkinSplitBuildPlugin(),
        ...(isProduction ? [stripExtensionHtmlCommentsBuildPlugin()] : []),
        ...(enableBgBridge ? [extensionBackgroundBridgeProducerPlugin()] : []),
        ...(config.plugins ?? []),
    ];
    const build = config.build ??= {};
    build.chunkSizeWarningLimit ??= 1250;
    const rolldown = build.rolldownOptions ??= {};
    const output = rolldown.output ??= {};
    for (const target of Array.isArray(output) ? output : [output]) {
        if (target.codeSplitting !== undefined || target.manualChunks !== undefined) continue;
        target.codeSplitting = {
            groups: [
                // 将极小的 Vite 异步预加载辅助函数独立成块，防止 Rolldown 将其塞进重型功能块导致 popup/options 冷启动连带拉入 AI/OCR/PDF 运行时。
                {name: 'vite-preload', priority: 50, test: /vite[\\/]preload-helper\.js$/u},
                {name: 'vendor-dexie', priority: 35, test: /[\\/]node_modules[\\/]dexie[\\/]/u},
                {name: 'vendor-saxes', priority: 35, test: /[\\/]node_modules[\\/]saxes[\\/]/u},
                {name: 'vendor-jszip', priority: 35, test: /[\\/]node_modules[\\/]jszip[\\/]/u},
                {name: 'vendor-pako', priority: 35, test: /[\\/]node_modules[\\/]pako[\\/]/u},
                {name: 'vendor-noble', priority: 35, test: /[\\/]node_modules[\\/]@noble[\\/][^\\/]+[\\/]/u},
                {name: 'vendor-element-plus', priority: 32, test: /[\\/]node_modules[\\/](?:element-plus|@element-plus[\\/][^\\/]+)[\\/]/u},
                {name: 'vue-runtime', priority: 30, test: /[\\/]node_modules[\\/](?:@vue[\\/](?:reactivity|runtime-core|runtime-dom|shared)|vue)[\\/]/u},
                {name: 'domain-parser', priority: 30, test: /[\\/]node_modules[\\/](?:tldts|tldts-core)[\\/]/u},
                {name: 'popup-zh-cn-catalog', priority: 31, test: /fluentread-popup-zh-cn/u},
                {name: 'zh-cn-catalog', priority: 30, test: /(?:[\\/]src[\\/]core[\\/]i18n[\\/]messages[\\/](?!(?:pdfWorkspace|siteRulesWorkspace|glossaryWorkspace|fluentreadCloud|learningCenter|settingsUxPolish|thunderbirdPopup|onboarding)(?:\.[jt]s)?$|(?:pdf-workspace|site-rules-workspace|glossary-workspace|fluentread-cloud|learning-center|settings-ux-polish|image-ocr|thunderbird-popup)[\\/])|fluentread-compact-zh-cn)/u},
                {name: 'pdf-export', priority: 30, test: /[\\/]node_modules[\\/](?:pdf-lib|@pdf-lib[\\/][^\\/]+)[\\/]/u},
                {name: 'pdf-reader', priority: 30, test: /[\\/]node_modules[\\/]pdfjs-dist[\\/](?!.*\?url$)(?!build[\\/]pdf\.worker\.min\.mjs$)/u},
                {name: 'vendor-ai', priority: 30, test: /(?:[\\/]node_modules[\\/](?:@huggingface[\\/][^\\/]+|onnxruntime-web|onnxruntime-common)[\\/]|fluentread-(?:shared-onnx|kokoro-|transformers-v[34]-slim))/u},
                {name: 'vendor-utils', priority: 30, test: /[\\/]node_modules[\\/](?:@ctrl[\\/]tinycolor|lodash-es)[\\/]/u},
            ],
        };
    }
    if (enableBgBridge) {
        const applyBgBridge = (container: {output?: unknown; preserveEntrySignatures?: unknown; input?: unknown}): void => {
            container.preserveEntrySignatures = 'allow-extension';
            if (container.input && typeof container.input === 'object' && !Array.isArray(container.input)) {
                const inputRecord = container.input as Record<string, string>;
                for (const target of EXTENSION_BACKGROUND_BRIDGE_TARGETS) {
                    if (!(target.entryName in inputRecord)) {
                        inputRecord[target.entryName] = target.virtualId;
                    }
                }
            }
            const containerOutput = container.output;
            if (!containerOutput) return;
            for (const target of (Array.isArray(containerOutput) ? containerOutput : [containerOutput]) as Record<string, unknown>[]) {
                const prevEntryFileNames = target.entryFileNames;
                if (prevEntryFileNames === undefined) continue;
                target.entryFileNames = (chunkInfo: {name: string}) => {
                    if (EXTENSION_BG_BRIDGE_ENTRY_NAMES.has(chunkInfo.name)) {
                        return `chunks/${chunkInfo.name}.esm.js`;
                    }
                    if (typeof prevEntryFileNames === 'function') {
                        return (prevEntryFileNames as (info: {name: string}) => string)(chunkInfo);
                    }
                    if (typeof prevEntryFileNames === 'string') {
                        return prevEntryFileNames;
                    }
                    return '[name].js';
                };
            }
        };
        const buildRecord = build as Record<string, {output?: unknown; input?: unknown} | undefined>;
        if (buildRecord.rollupOptions) applyBgBridge(buildRecord.rollupOptions);
        applyBgBridge(rolldown as {output?: unknown; preserveEntrySignatures?: unknown; input?: unknown});
    }
}
