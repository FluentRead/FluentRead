/**
 * @file scripts/testing/wxt-asset-helpers.ts
 * 文件职责：封装 WXT 扩展构建中的产物打包收尾、快速本地打包开关、Unicode 非字符转义、体积预算计算与静态公共资源收集逻辑。
 * 主要内容：
 * - 提供 `finalizeExtensionZip` 使用原生标准 ZIP 校验（并在非常规流式/ZIP64 包时回退 JSZip）验证 Chrome ZIP 全量 CRC32 与固定身份并清理旧命名包；
 * - 提供 `isFastZipEnabled` 判断是否通过 `FLUENTREAD_ZIP_FAST=1` 启用本地快速打包模式；
 * - 提供 `escapeExtensionNoncharacters` 插件在 chunk 写出前将 U+FFFE/U+FFFF 转为 ASCII 转义；
 * - 提供 `resolveExtensionBuildBudget` 按浏览器与开发/生产模式计算精确磁盘体积预算；
 * - 提供 `pruneSafariDisallowedPublicAssets`、`safariAboutImagesStubBuildPlugin` 与 `assertNoSafariDisallowedOutputAssets` 在 Safari 构建中剔除并校验 App Store 受限的赞赏与个人微信二维码资源；
 * - 提供 `collectStaticExtensionPublicAssets` 收集第三方许可、语言包与 PDF.js/wllama 静态资产。
 * 模块边界：纯构建期产物校验与静态资产清单模块，不负责 ONNX WASM 变体拼接或浏览器运行时逻辑。
 */
import fs from 'node:fs';
import {createRequire} from 'node:module';
import {dirname, resolve} from 'node:path';
import {createExtensionMetadataLocaleFiles} from '../../src/core/i18n/bundles';
import {createExtensionUiLanguageBundleFiles, createPopupUiLanguageBundleFiles} from '../i18n/extensionLanguageBundles';
import {parseStandardZip, readStandardZipEntry, type StandardZipLayout, type VerifiedStandardZip} from '../wasm/compact-extension-zip';

export type {VerifiedStandardZip};
import {
    resolveOverrideOnnxWasmPair,
    resolveOverrideWllamaWasmPath,
    type OnnxWasmVariant,
    type ResolvedOnnxWasmOverridePair,
} from '../wasm/minimal-wasm-manifest';
import {prepareStrippedWasmFile} from '../wasm/wasm-section-strip';
import {dictionaryScriptAssets} from './dictionary-script-build';
import {hypothesisAssets} from './hypothesis-assets';
import {PDFJS_DECODER_FILES, PDFJS_STANDARD_FONT_FILES} from './pdfjs-assets.mjs';
import {resolveOnnxWasmVariant} from './wxt-manifest-helpers';

export type ExtensionPublicAsset =
    | {absoluteSrc: string; relativeDest: string}
    | {relativeDest: string; contents: string};

/** Safari App Store 审核（Guideline 3.1.1 / 2.1）禁止随包分发外部赞赏与个人微信二维码资源。 */
export const SAFARI_EXCLUDED_PUBLIC_ASSETS: ReadonlySet<string> = new Set([
    'misc/approve.jpg',
]);

const SAFARI_DISALLOWED_OUTPUT_PATTERNS: readonly RegExp[] = [
    /(?:^|\/)misc\/approve\.jpg$/iu,
    /(?:^|\/)[^/]*wechat-contact[^/]*$/iu,
];

const ABOUT_IMAGES_MODULE = /[\\/]src[\\/]app[\\/]options[\\/]aboutImages(?:\.ts)?$/u;
const RELATIVE_ABOUT_IMAGES = /^\.\.?[\\/]aboutImages(?:\.ts)?$/u;
const OPTIONS_APP_DIR = /[\\/]src[\\/]app[\\/]options[\\/]/u;
const SAFARI_ABOUT_IMAGES_VIRTUAL_ID = '\0fluentread-safari-about-images-stub';

/**
 * Safari 构建期将 aboutImages 替换为返回空串的桩模块，
 * 避免 OptionsApp.vue 的静态导入把个人微信二维码 wechat-contact.jpg 打入 Safari 扩展包。
 */
export function safariAboutImagesStubBuildPlugin() {
    return {
        name: 'fluentread-safari-about-images-stub',
        enforce: 'pre' as const,
        resolveId(source: string, importer?: string) {
            if (ABOUT_IMAGES_MODULE.test(source)) return SAFARI_ABOUT_IMAGES_VIRTUAL_ID;
            if (importer && RELATIVE_ABOUT_IMAGES.test(source) && OPTIONS_APP_DIR.test(importer)) {
                return SAFARI_ABOUT_IMAGES_VIRTUAL_ID;
            }
            return null;
        },
        load(id: string) {
            if (id !== SAFARI_ABOUT_IMAGES_VIRTUAL_ID) return null;
            return [
                'export function getSupportImageUrl() { return ""; }',
                'export function getContactImageUrl() { return ""; }',
            ].join('\n');
        },
    };
}

/** 从 Safari 扩展公共资源列表中剔除受限赞赏资产，Chrome/Edge/Firefox 原样保留。 */
export function pruneSafariDisallowedPublicAssets(
    browser: string,
    files: Array<{relativeDest: string}>,
): void {
    if (browser !== 'safari') return;
    for (let index = files.length - 1; index >= 0; index -= 1) {
        const normalized = files[index]!.relativeDest.replace(/\\/gu, '/').replace(/^\/+/u, '');
        if (SAFARI_EXCLUDED_PUBLIC_ASSETS.has(normalized)) {
            files.splice(index, 1);
        }
    }
}

/** 构建完成后递归核验 Safari 产物目录，禁止任何赞赏码或个人微信二维码残留。 */
export function assertNoSafariDisallowedOutputAssets(browser: string, outDir: string): void {
    if (browser !== 'safari' || !fs.existsSync(outDir)) return;
    const violations: string[] = [];
    const walk = (dir: string, prefix: string): void => {
        for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
            const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
            if (entry.isDirectory()) {
                walk(resolve(dir, entry.name), rel);
            } else if (SAFARI_DISALLOWED_OUTPUT_PATTERNS.some(pattern => pattern.test(rel))) {
                violations.push(rel);
            }
        }
    };
    walk(outDir, '');
    if (violations.length > 0) {
        throw new Error(`Safari 构建不得包含受限二维码资源：${violations.join(', ')}`);
    }
}

/** 本地 FLUENTREAD_ZIP_FAST=1 或非标签 PR CI 默认启用快速打包（FLUENTREAD_ZIP_FAST=0 显式关闭）；发布与其它 CI 始终强制执行 Zopfli 全量压缩。 */
export function isFastZipEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
    if (env.FLUENTREAD_ZIP_FAST === '0') return false;
    const isCi = Boolean(env.CI && env.CI !== '0' && env.CI !== 'false');
    if (isCi) {
        return env.GITHUB_EVENT_NAME === 'pull_request' && !env.GITHUB_REF?.startsWith('refs/tags/');
    }
    return env.FLUENTREAD_ZIP_FAST === '1';
}

/** Chrome 只交付保留固定身份的原 ZIP；验证成功后清理同版本旧商店包，并返回已解码的标准 ZIP 上下文供后续压缩复用。 */
export async function finalizeAndVerifyExtensionZip(browser: string, zipPath: string): Promise<VerifiedStandardZip | undefined> {
    if (browser !== 'chrome') return undefined;
    if (!zipPath.endsWith('.zip')) throw new Error('Chrome 安装包路径必须以 .zip 结尾');
    const bytes = fs.readFileSync(zipPath);
    let manifestText: string | undefined;
    let standardLayout: StandardZipLayout | undefined;
    try {
        standardLayout = parseStandardZip(bytes);
    } catch (error) {
        // 仅在合法但超出标准单盘子集的格式（数据描述符或 ZIP64）时回退至 JSZip，结构损坏直接拒绝。
        const code = (error as {code?: unknown})?.code;
        if (code !== 'DATA_DESCRIPTOR' && code !== 'ZIP64') throw error;
        standardLayout = undefined;
    }
    let decodedEntries: Map<string, Buffer> | undefined;
    if (standardLayout) {
        decodedEntries = new Map<string, Buffer>();
        for (const entry of standardLayout.entries) {
            const content = readStandardZipEntry(bytes, entry);
            decodedEntries.set(entry.name, content);
            if (entry.name === 'manifest.json') manifestText = content.toString('utf8');
        }
    } else {
        const {default: JSZip} = await import('jszip');
        const archive = await JSZip.loadAsync(bytes, {checkCRC32: true});
        const entry = archive.file('manifest.json');
        manifestText = entry ? await entry.async('string') : undefined;
    }
    if (manifestText === undefined) throw new Error('Chrome 安装包缺少 manifest.json');
    const manifest = JSON.parse(manifestText);
    if (typeof manifest.key !== 'string' || !manifest.key.trim()) {
        throw new Error('Chrome 安装包缺少固定扩展 ID 的 key');
    }
    // 只删除本次产物的确切旧命名，不扫描历史版本、其他浏览器或证据目录。
    fs.rmSync(`${zipPath.slice(0, -4)}-store.zip`, {force: true});
    return standardLayout && decodedEntries ? {bytes, layout: standardLayout, decodedEntries} : undefined;
}

/** Chrome 只交付保留固定身份的原 ZIP；验证成功后清理同版本旧商店包。 */
export async function finalizeExtensionZip(browser: string, zipPath: string): Promise<void> {
    await finalizeAndVerifyExtensionZip(browser, zipPath);
}

/**
 * Edge 的扩展内容脚本加载器会拒绝产物中的 Unicode 非字符 U+FFFE/U+FFFF，
 * 并把它们误报成“不是 UTF-8 编码”。部分第三方解析器会把源码中的转义
 * 序列展开成这些字符，因此在最终 JavaScript chunk 中重新写成 ASCII 转义，
 * 保持运行时值不变，同时避免扩展加载失败。
 */
export function escapeExtensionNoncharacters() {
    const escapeActualNoncharacters = (code: string) => code.replace(/[\uFFFE\uFFFF]/g, (character) => {
        const codePoint = character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0');
        return `\\u${codePoint}`;
    });

    return {
        name: 'escape-extension-noncharacters',
        generateBundle(_options: unknown, bundle: Record<string, {type: string; code?: string}>) {
            // 部分构建阶段会在 renderChunk 之后再次序列化字符串，因此在
            // 写入扩展目录前再检查一次最终 chunk，覆盖后台脚本等产物。
            for (const chunk of Object.values(bundle)) {
                if (chunk.type !== 'chunk' || chunk.code === undefined) continue;
                if (!chunk.code.includes('\uFFFE') && !chunk.code.includes('\uFFFF')) continue;

                const escaped = escapeActualNoncharacters(chunk.code);
                if (escaped !== chunk.code) chunk.code = escaped;
            }
        },
    };
}

/**
 * 生产扩展磁盘产物预算（单位：字节）：
 * - Chrome / Edge（ONNX JSPI 变体，基于最新主干实测 ~45.72 MB）：收紧至 48.0 MB（较原 50.84 MB 压缩 ~2.84 MB 冗余，保留 ~2.28 MB 正常迭代余量）；
 * - Firefox / Safari（ONNX Asyncify 变体，基于最新主干实测 ~53.50 MB）：收紧至 56.0 MB（较原 59.90 MB 压缩 ~3.90 MB 冗余，保留 ~2.50 MB 正常迭代余量）。
 * 如确因合理新能力接近预算，先运行 `pnpm analyze:bundle .output/<target>` 核验构成后再显式调整基线。
 */
export const EXTENSION_PRODUCTION_BUILD_BUDGETS: Readonly<Record<'jspi' | 'asyncify', number>> = Object.freeze({
    jspi: 48_000_000,
    asyncify: 56_000_000,
});

/** 按目标浏览器与开发/生产模式计算磁盘产物总预算（单位：字节）。 */
export function resolveExtensionBuildBudget(
    browser: string,
    dev: boolean,
    devSourcemaps = process.env.FLUENTREAD_DEV_SOURCEMAPS === '1',
): number {
    if (dev) {
        return devSourcemaps ? 170_000_000 : 70_000_000;
    }

    return EXTENSION_PRODUCTION_BUILD_BUDGETS[resolveOnnxWasmVariant(browser)];
}

const READING_ANNOTATION_NOTICES: readonly [string, string][] = [
    ['@faanau/kuromoji/LICENSE-2.0.txt', 'kuromoji-Apache-2.0.txt'],
    ['@faanau/kuromoji/NOTICE.md', 'kuromoji-NOTICE.md'],
    ['kuroshiro/LICENSE', 'kuroshiro-MIT.txt'],
    ['pinyin-pro/LICENSE', 'pinyin-pro-MIT.txt'],
    ['thai-rtgs/LICENSE', 'thai-rtgs-MIT.txt'],
];

const THIRD_PARTY_NOTICES: readonly [string, string][] = [
    ['@wllama/wllama/LICENCE', 'wllama-MIT.txt'],
    ['@noble/hashes/LICENSE', 'noble-hashes-MIT.txt'],
    ['pdfjs-dist/LICENSE', 'pdfjs-bidi-Apache-2.0.txt'],
    ['bidi-js/LICENSE.txt', 'bidi-js-MIT.txt'],
    ['ppu-paddle-ocr/LICENSE', 'ppu-paddle-ocr-MIT.txt'],
];

/**
 * 解析 wllama.wasm 覆盖路径：
 * - `FLUENTREAD_MINIMAL_WLLAMA_WASM_PATH=0` 显式关闭，始终打包原版 `@wllama/wllama`；
 * - 显式指定路径时严格校验并返回；
 * - 未指定时仅在 `.wxt/minimal-wasm/wllama/wllama.wasm` 与同目录校验清单（ABI/bytes/SHA-256）同时存在且校验通过时自动启用，绝不静默采用无清单的裸二进制。
 */
export function resolveMinimalWllamaWasmPath(
    projectRoot: string,
    env: NodeJS.ProcessEnv = process.env,
): string | null {
    const rawOverride = env.FLUENTREAD_MINIMAL_WLLAMA_WASM_PATH?.trim();
    if (rawOverride === '0') return null;
    if (rawOverride) return resolveOverrideWllamaWasmPath(env);
    const stagedDir = resolve(projectRoot, '.wxt/minimal-wasm/wllama');
    const candidateWasm = resolve(stagedDir, 'wllama.wasm');
    const hasManifest = fs.existsSync(resolve(stagedDir, 'minimal-wasm-manifest.wllama.json'))
        || fs.existsSync(resolve(stagedDir, 'minimal-wasm-manifest.json'));
    if (!fs.existsSync(candidateWasm) || !hasManifest) return null;
    return resolveOverrideWllamaWasmPath({FLUENTREAD_MINIMAL_WLLAMA_WASM_PATH: candidateWasm});
}

/** 解析 ONNX Runtime `.mjs` + `.wasm` 覆盖对：仅在显式配置环境变量时启用，绝不自动发现 `.wxt/minimal-wasm/`，默认始终打包原版 WebGPU `onnxruntime-web`。 */
export function resolveMinimalOnnxWasmPair(
    _projectRoot: string,
    variant: OnnxWasmVariant,
    env: NodeJS.ProcessEnv = process.env,
): ResolvedOnnxWasmOverridePair | null {
    return resolveOverrideOnnxWasmPair(variant, env);
}

/** 收集除 ONNX 变体与 Safari 后台页外的全部扩展公共静态资源与第三方许可文件。 */
export function collectStaticExtensionPublicAssets(projectRoot: string): ExtensionPublicAsset[] {
    const files: ExtensionPublicAsset[] = [
        ...hypothesisAssets(projectRoot),
        ...dictionaryScriptAssets(projectRoot),
        // 仅保留本地算法的许可；日语词典与印地语语言数据首次使用时下载校验并缓存。
        ...READING_ANNOTATION_NOTICES.map(([source, destination]) => ({
            absoluteSrc: resolve(projectRoot, 'node_modules', source),
            relativeDest: `third-party-notices/${destination}`,
        })),
        // 非中文界面文案：en-US 保持完整本地文件，其余五语按固定远程基线生成紧凑 delta-v1 增量包，运行时经国内外多镜像校验并缓存基线后无损合并。
        ...createExtensionUiLanguageBundleFiles(projectRoot),
        // Popup 专属离线紧凑语言包（7 语均为独立 compact-v1，首屏零远程基线读取与合并）。
        ...createPopupUiLanguageBundleFiles(projectRoot),
        // 安装名称、功能说明和工具栏提示由浏览器按界面语言解析，复用七语资源。
        ...createExtensionMetadataLocaleFiles(),
        ...THIRD_PARTY_NOTICES.map(([source, destination]) => ({
            absoluteSrc: resolve(projectRoot, 'node_modules', source),
            relativeDest: `third-party-notices/${destination}`,
        })),
        ...PDFJS_DECODER_FILES.map((file) => {
            const rawPath = resolve(projectRoot, 'node_modules/pdfjs-dist/wasm', file);
            return {
                absoluteSrc: file.endsWith('.wasm') ? prepareStrippedWasmFile(projectRoot, rawPath, `pdfjs-${file}`) : rawPath,
                relativeDest: `pdfjs/wasm/${file}`,
            };
        }),
        ...PDFJS_STANDARD_FONT_FILES.map((file) => ({
            absoluteSrc: resolve(projectRoot, 'node_modules/pdfjs-dist/standard_fonts', file),
            relativeDest: `pdfjs/standard_fonts/${file}`,
        })),
        {
            // ppu-paddle-ocr and ppu-ocv restrict ./package.json and ./LICENSE in exports;
            // resolve via entry points through the dependency graph for pnpm/hoisted compatibility.
            absoluteSrc: resolve(
                dirname(
                    createRequire(
                        createRequire(resolve(projectRoot, 'package.json')).resolve('ppu-paddle-ocr'),
                    ).resolve('ppu-ocv'),
                ),
                'LICENSE',
            ),
            relativeDest: 'third-party-notices/ppu-ocv-MIT.txt',
        },
        {
            absoluteSrc: prepareStrippedWasmFile(
                projectRoot,
                resolveMinimalWllamaWasmPath(projectRoot) ?? resolve(projectRoot, 'node_modules/@wllama/wllama/esm/wasm/wllama.wasm'),
                'wllama.wasm',
            ),
            relativeDest: 'fluent-read-ai/wllama.wasm',
        },
    ];

    return files;
}
