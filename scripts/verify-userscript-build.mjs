/**
 * @file scripts/verify-userscript-build.mjs
 * 文件职责：校验统一独立版 userscript 产物的元信息、零远程 @require、许可声明、分层 CSS、体积预算、排除项与隔离 VM 兼容层。
 * 主要内容：静态协议断言、隔离 VM 兼容层校验、软告警/硬上限体积预算检查与 `--update-baseline` 基线刷新 CLI。
 * 模块边界：只读取构建产物、本地包版本和预算文件，不安装脚本、不访问外部页面或修改运行配置。
 */
import {execFileSync} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';
import path, {dirname, resolve} from 'node:path';
import process from 'node:process';
import {fileURLToPath, pathToFileURL} from 'node:url';
import vm from 'node:vm';
import {
    DEFAULT_USERSCRIPT_SIZE_BUDGET_PATH,
    evaluateUserscriptStandaloneSize,
    loadUserscriptSizeBudget,
    updateUserscriptSizeBudget,
} from './testing/userscript-size-budget.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const defaultArtifact = resolve(root, '.output/userscript/fluent-read.user.js');

function parseCliArgs(argv) {
    const options = {
        artifact: defaultArtifact,
        budgetPath: DEFAULT_USERSCRIPT_SIZE_BUDGET_PATH,
        updateBaseline: false,
        commit: undefined,
    };
    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index];
        if (arg === '--') continue;
        if (arg === '--update-baseline') {
            options.updateBaseline = true;
            continue;
        }
        if (arg === '--artifact' || arg === '--budget' || arg === '--commit') {
            const value = argv[++index];
            if (!value || value.startsWith('--')) throw new Error(`${arg} requires a value`);
            if (arg === '--artifact') options.artifact = resolve(value);
            else if (arg === '--budget') options.budgetPath = resolve(value);
            else options.commit = value;
            continue;
        }
        throw new Error(`Unknown argument: ${arg}`);
    }
    return options;
}

function resolveCurrentShortCommit() {
    try {
        return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
            cwd: root,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
    } catch {
        return undefined;
    }
}

export async function verifyUserscriptBuild(argv = process.argv.slice(2)) {
    const options = parseCliArgs(argv);
    const artifact = options.artifact;
    const source = readFileSync(artifact, 'utf8');
    const metadataEnd = source.indexOf('// ==/UserScript==');
    if (metadataEnd < 0) throw new Error('Userscript verification failed: metadata is missing');
    const metadataHeader = `${source.slice(0, metadataEnd + '// ==/UserScript=='.length)}\n`;
    const metadata = source.slice(0, metadataEnd);
    const metaArtifact = resolve(dirname(artifact), 'fluent-read.meta.js');
    const shouldVerifyMeta = artifact === defaultArtifact || existsSync(metaArtifact);
    if (shouldVerifyMeta) {
        if (!existsSync(metaArtifact)) {
            throw new Error(`Userscript verification failed: missing sidecar metadata file ${metaArtifact}`);
        }
        const metaSource = readFileSync(metaArtifact, 'utf8');
        if (metaSource !== metadataHeader) {
            throw new Error('Userscript verification failed: fluent-read.meta.js must match fluent-read.user.js metadata header byte-for-byte');
        }
        if (Buffer.byteLength(metaSource) > 16_384) {
            throw new Error(`Userscript verification failed: fluent-read.meta.js is unexpectedly large (${Buffer.byteLength(metaSource)} bytes)`);
        }
    }
    const {userscriptVersion} = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
    const {version: vueVersion} = JSON.parse(readFileSync(resolve(root, 'node_modules/vue/package.json'), 'utf8'));
    const {version: elementPlusVersion} = JSON.parse(readFileSync(resolve(root, 'node_modules/element-plus/package.json'), 'utf8'));

    const preludeStartMarker = '/* FluentRead userscript compatibility prelude:start */';
    const preludeEndMarker = '/* FluentRead userscript compatibility prelude:end */';
    const preludeStart = source.indexOf(preludeStartMarker);
    const preludeEnd = preludeStart >= 0
        ? source.indexOf(preludeEndMarker, preludeStart) + preludeEndMarker.length
        : -1;
    const bootstrapStart = source.indexOf('globalThis.__FLUENTREAD_ICON_DATA__=');
    const guardStartMarker = '/* FluentRead userscript execution guard:start */';
    const guardEndMarker = '/* FluentRead userscript execution guard:end */';
    const guardStart = source.indexOf(guardStartMarker);
    const guardCondition = guardStart >= 0
        ? source.indexOf('if (!globalThis.__fluentReadUserscriptBootstrapped) {', guardStart)
        : -1;
    const guardEnd = guardCondition >= 0 ? source.indexOf(guardEndMarker, guardCondition) : -1;

    const assertions = [
        [source.startsWith('// ==UserScript==\n'), 'Metadata must be the first bytes'],
        [source.split('// ==UserScript==').length === 2, 'Metadata header must occur exactly once'],
        [metadata.includes(`// @version      ${userscriptVersion}`), 'Userscript version is stale'],
        [/^\/\/ @updateURL\s+https:\/\/[^\s]+$/mu.test(metadata), 'Userscript @updateURL must be an HTTPS URL'],
        [/^\/\/ @downloadURL\s+https:\/\/[^\s]+$/mu.test(metadata), 'Userscript @downloadURL must be an HTTPS URL'],
        [metadata.includes('// @inject-into  content'), 'GM APIs require content-world injection'],
        [metadata.includes('// @connect      *'), 'Provider requests require @connect'],
        [metadata.includes('// @grant        GM.getValue') && metadata.includes('// @grant        GM.setValue'), 'Safari GM storage grants are required'],
        [metadata.includes('// @grant        GM.xmlHttpRequest'), 'Safari request grant is missing'],
        [metadata.includes('// @grant        GM_xmlhttpRequest'), 'Classic request grant is missing'],
        [metadata.includes('// @grant        GM.openInTab') && metadata.includes('// @grant        GM_openInTab'), 'Settings tab grants are missing'],
        [!/^\/\/ @require\s/gmu.test(metadata), 'Standalone installation must not need remote JavaScript'],
        [!source.includes('FluentRead/FluentRead@main/userscript/'), 'Userscript resources must use an immutable commit'],
        [source.includes('globalThis.__fluentReadUserscriptCssCompressed='), 'Userscript Page Core CSS must be compressed'],
        [source.includes('globalThis.__fluentReadUserscriptOptionsCssCompressed='), 'Userscript Options CSS must be split and compressed'],
        [source.includes('fluentread-userscript-settings'), 'Full Options route is missing'],
        [source.includes('__FLUENTREAD_BROWSER_CAPABILITY_BUILD__:userscript:mv2__'), 'Userscript browser capability marker is missing'],
        [source.includes('pako 2.1.0 —'), 'Bundled gzip fallback or license notice is missing'],
        [source.includes(`@vue/runtime-dom ${vueVersion} — MIT`), 'Bundled Vue or license notice is missing'],
        [source.includes(`element-plus ${elementPlusVersion} — MIT`), 'Bundled UI or license notice is missing'],
        [!/(^|[^\w])import\s*\(/u.test(source), 'The artifact must not contain runtime dynamic imports'],
        [!/\bglobalThis\s*(?:\.\s*(?:browser|chrome)\b|\[\s*['"](?:browser|chrome)['"]\s*\])/u.test(source), 'Privileged browser shims must stay lexical'],
        [preludeStart >= 0 && preludeEnd > preludeStart, 'Compatibility prelude markers are missing'],
        [guardStart >= 0 && guardCondition > guardStart && preludeStart > guardCondition && guardEnd > bootstrapStart, 'Complete runtime must be inside the duplicate-injection guard'],
        [source.split(guardStartMarker).length === 2 && source.split(guardEndMarker).length === 2, 'Execution guard markers must occur exactly once'],
        [bootstrapStart > preludeEnd, 'Compatibility prelude must run before the artifact bootstrap and IIFE'],
        [!source.includes('fluent-read-area-translator-container'), 'Area translator must be excluded from userscript'],
        [!source.includes('fluent-read-image-translation-root'), 'Image translator must be excluded from userscript'],
        [!source.includes('data-fr-slot'), 'Extension-only image context protocol must be excluded'],
        [!source.includes('imageLabelContext') && !source.includes('imageLabelSlots'), 'Extension-only image label metadata must be excluded'],
        [!source.includes('fluent-read-video-subtitle-style'), 'Video subtitle runtime must be excluded from userscript'],
        [!source.includes('onnx-community/Qwen3-0.6B-ONNX') && !source.includes('onnx-community/Qwen2.5-0.5B'), 'Highlight model artifacts must be excluded from userscript'],
        [!source.includes('90ad34e62bb47572a06e0235696076976d59e9fcf5ab173d9a44689ba01b7d52') && !source.includes('8a04114ba59cc42b47d804d35d1d5c61d746ae4634f41f796768c6e302d39b9e'), 'Highlight artifact manifests must be removed when only model preferences are used'],
        [!source.includes('fluent-read-writing-assistant'), 'Writing assistant runtime must be excluded'],
        [!source.includes('fluent-read-vocabulary-reencounter'), 'Vocabulary reencounter runtime must be excluded from userscript'],
        [!source.includes('fluent-read-sentence-actions'), 'Sentence actions runtime must be excluded from userscript'],
        [!source.includes('fluent:prefill'), 'Page-driven New API config bridge must be excluded from userscript'],
        [!source.includes('CHROME_TRANSLATE_OFFSCREEN'), 'Chrome offscreen translator must be excluded from userscript'],
        [!source.includes('FLUENT_READ_OFFSCREEN_READY'), 'Extension Offscreen client must be excluded from userscript'],
        [!source.includes('fluent-read-background-dom-runtime'), 'Firefox background DOM host must be excluded from userscript'],
        [!source.includes('LOCAL_TRANSLATION_TRANSLATE'), 'Local translation Offscreen transport must be excluded from userscript'],
        [!source.includes('edge-ai-resource-hub'), 'Edge AI Resource Hub must be excluded'],
        [!source.includes('fr-selection-highlight') && !source.includes('fr-selection-underline'), 'Native PDF annotation controls must be excluded'],
        [!source.includes('hypothesis/build/'), 'Packaged Hypothesis client must be excluded'],
        [!source.includes('pdf-figure-lightbox'), 'PDF figure translation UI must be excluded from userscript'],
    ];

    for (const [passed, message] of assertions) {
        if (!passed) throw new Error(message);
    }

    const context = vm.createContext({});
    vm.runInContext(`
        globalThis.browser = {sentinel: 'page-browser'};
        globalThis.chrome = {sentinel: 'page-chrome'};
        delete Object.fromEntries;
        delete Promise.allSettled;
        delete Array.prototype.flatMap;
    `, context);
    vm.runInContext(source.slice(preludeStart, preludeEnd), context);

    const runtimeAssertions = [
        [vm.runInContext(`JSON.stringify(Object.fromEntries([['first', 1], ['second', 2]]))`, context) === '{"first":1,"second":2}', 'Object.fromEntries polyfill failed'],
        [vm.runInContext(`JSON.stringify([1, , 3].flatMap(function (value, index) { return [value, index]; }))`, context) === '[1,0,3,2]', 'Array.prototype.flatMap polyfill failed'],
        [vm.runInContext(`Object.getOwnPropertyDescriptor(Object, 'fromEntries').enumerable === false`, context), 'Object.fromEntries polyfill must be non-enumerable'],
        [vm.runInContext(`Object.getOwnPropertyDescriptor(Promise, 'allSettled').enumerable === false`, context), 'Promise.allSettled polyfill must be non-enumerable'],
        [vm.runInContext(`Object.getOwnPropertyDescriptor(Array.prototype, 'flatMap').enumerable === false`, context), 'Array.prototype.flatMap polyfill must be non-enumerable'],
        [vm.runInContext(`globalThis.browser.sentinel === 'page-browser' && globalThis.chrome.sentinel === 'page-chrome'`, context), 'Compatibility prelude must not replace page globals'],
    ];
    const settled = await vm.runInContext(`
        Promise.allSettled([Promise.resolve('ok'), Promise.reject('failed')]).then(function (values) {
            return JSON.stringify(values);
        })
    `, context);
    runtimeAssertions.push([
        settled === '[{"status":"fulfilled","value":"ok"},{"status":"rejected","reason":"failed"}]',
        'Promise.allSettled polyfill failed',
    ]);
    for (const [passed, message] of runtimeAssertions) {
        if (!passed) throw new Error(`Userscript compatibility verification failed: ${message}`);
    }

    const bytes = Buffer.byteLength(source);
    if (options.updateBaseline) {
        const updated = updateUserscriptSizeBudget(options.budgetPath, bytes, {
            updatedFromCommit: options.commit ?? resolveCurrentShortCommit(),
        });
        console.log(`[userscript-size] Updated baseline in ${options.budgetPath} to ${updated.baselineBytes.toLocaleString('en-US')} bytes (soft +${updated.softWarnDeltaBytes.toLocaleString('en-US')}, hard +${updated.hardMaxDeltaBytes.toLocaleString('en-US')})`);
        console.log(`Verified ${path.relative(root, artifact)} (${bytes.toLocaleString()} bytes; no @require)`);
        return {bytes, status: 'ok', updated};
    }

    const budget = loadUserscriptSizeBudget(options.budgetPath);
    const evaluation = evaluateUserscriptStandaloneSize(bytes, budget);
    if (evaluation.status === 'fail') {
        throw new Error(evaluation.message);
    }
    if (evaluation.status === 'warn') {
        console.warn(evaluation.message);
    }
    console.log(`Verified ${path.relative(root, artifact)} (${bytes.toLocaleString()} bytes; no @require)`);
    return evaluation;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    await verifyUserscriptBuild();
}
