/**
 * @file scripts/verify-userscript-build.mjs
 * 文件职责：校验 userscript 产物的元信息、资源协议、体积与兼容性运行边界。
 * 主要内容：静态断言及隔离 VM 兼容层检查；体积预算按已测量的共享功能增量调整。
 * 模块边界：只读取构建产物和本地包版本，不安装脚本、不访问外部页面或修改运行配置。
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import vm from 'node:vm';

const root = process.cwd();
const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const vueVersion = JSON.parse(fs.readFileSync(path.join(root, 'node_modules/vue/package.json'), 'utf8')).version;
const elementPlusVersion = JSON.parse(fs.readFileSync(path.join(root, 'node_modules/element-plus/package.json'), 'utf8')).version;
const vueRequire = `// @require      https://cdn.jsdelivr.net/npm/vue@${vueVersion}/dist/vue.global.prod.js`;
const vueBridgeRequire = '// @require      https://cdn.jsdelivr.net/gh/FluentRead/FluentRead@b43682e165ae060b30e7e9d071dfdd5e48a5f295/userscript/vueElementPlusBridge.v1.js';
const elementPlusRequire = `// @require      https://cdn.jsdelivr.net/npm/element-plus@${elementPlusVersion}/dist/index.full.min.js`;
const artifactPath = path.join(root, '.output/userscript/fluent-read.user.js');
const source = fs.readFileSync(artifactPath, 'utf8');
const artifactBytes = Buffer.byteLength(source);
// 当前油猴脚本精简产物体积上限（保留全部协议、资源、排除项和 VM 断言，按 1 KB 步长递增）。
// 新增翻译加载样式每日随机/每次随机、8 语言文案、离屏动画暂停与界面与弹窗滚动优化，实测 2,382,456 字节，按 1 KB 步长最小增至 2,383,100。
const MAX_USERSCRIPT_BYTES = 2_383_100;
const preludeStartMarker = '/* FluentRead userscript compatibility prelude:start */';
const preludeEndMarker = '/* FluentRead userscript compatibility prelude:end */';
const preludeStart = source.indexOf(preludeStartMarker);
const preludeEnd = source.indexOf(preludeEndMarker, preludeStart) + preludeEndMarker.length;
const bootstrapStart = source.indexOf('globalThis.__FLUENTREAD_ICON_DATA__=');
const guardStartMarker = '/* FluentRead userscript execution guard:start */';
const guardEndMarker = '/* FluentRead userscript execution guard:end */';
const guardStart = source.indexOf(guardStartMarker);
const guardCondition = source.indexOf('if (!globalThis.__fluentReadUserscriptBootstrapped) {', guardStart);
const guardEnd = source.indexOf(guardEndMarker, guardCondition);

const assertions = [
  [source.startsWith('// ==UserScript==\n'), 'metadata header must be the first bytes'],
  [source.includes(`// @version      ${packageJson.userscriptVersion}`), 'metadata must use userscriptVersion'],
  [source.includes(`流畅阅读 V${packageJson.version} · Userscript V${packageJson.userscriptVersion}`), 'settings must distinguish the localized product and userscript versions'],
  [source.includes('// @grant        GM_xmlhttpRequest'), 'GM_xmlhttpRequest grant is required'],
  [source.includes('// @grant        GM.getValue') && source.includes('// @grant        GM.setValue'), 'Safari GM storage grants are required'],
  [source.includes('// @grant        GM.xmlHttpRequest'), 'Safari GM request grant is required'],
  [source.includes('// @inject-into  content'), 'Safari GM APIs require content-world injection'],
  [source.includes('// @connect      *'), 'provider requests require @connect'],
  [source.includes(vueRequire), 'pinned Vue @require is missing'],
  [source.includes(vueBridgeRequire), 'pinned Vue / Element Plus UMD bridge @require is missing'],
  [!source.includes('FluentRead/FluentRead@main/userscript/'), 'userscript resources must use an immutable commit'],
  [source.includes(elementPlusRequire), 'pinned Element Plus @require is missing'],
  [source.indexOf(vueRequire) < source.indexOf(vueBridgeRequire)
    && source.indexOf(vueBridgeRequire) < source.indexOf(elementPlusRequire), 'Vue bridge must load between Vue and Element Plus'],
  [source.includes('// @require      https://cdn.jsdelivr.net/npm/pako@2.1.0/dist/pako_inflate.min.js'), 'pako fallback @require is missing'],
  [source.includes('globalThis.__fluentReadUserscriptCssCompressed='), 'userscript CSS must be compressed'],
  [source.includes('__FLUENTREAD_BROWSER_CAPABILITY_BUILD__:userscript:mv2__'), 'userscript browser capability marker is missing'],
  [artifactBytes <= MAX_USERSCRIPT_BYTES,
    `artifact is ${artifactBytes.toLocaleString()} bytes; ${Math.max(0, artifactBytes - MAX_USERSCRIPT_BYTES).toLocaleString()} bytes over the ${MAX_USERSCRIPT_BYTES.toLocaleString()}-byte size budget`],
  [!/(^|[^\w])import\s*\(/u.test(source), 'the artifact must not contain runtime dynamic imports'],
  [!/\bglobalThis\s*(?:\.\s*(?:browser|chrome)\b|\[\s*['"](?:browser|chrome)['"]\s*\])/u.test(source), 'privileged browser shims must stay lexical'],
  [source.split('// ==UserScript==').length === 2, 'metadata header must occur exactly once'],
  [preludeStart >= 0 && preludeEnd > preludeStart, 'compatibility prelude markers are missing'],
  [guardStart >= 0 && guardCondition > guardStart && preludeStart > guardCondition && guardEnd > bootstrapStart, 'complete runtime must be inside the duplicate-injection guard'],
  [source.split(guardStartMarker).length === 2 && source.split(guardEndMarker).length === 2, 'execution guard markers must occur exactly once'],
  [bootstrapStart > preludeEnd, 'compatibility prelude must run before the artifact bootstrap and IIFE'],
  [source.length > 10_000, 'artifact is unexpectedly small'],
  [!source.includes('fluent-read-area-translator-container'), 'area translator must be excluded from userscript'],
  [!source.includes('fluent-read-image-translation-root'), 'image translator must be excluded from userscript'],
  [!source.includes('data-fr-slot'), 'extension-only image context protocol must be excluded from userscript'],
  [!source.includes('fluent-read-video-subtitle-style'), 'video subtitle runtime must be excluded from userscript'],
  [!source.includes('onnx-community/Qwen3-0.6B-ONNX') && !source.includes('onnx-community/Qwen2.5-0.5B'), 'highlight model artifacts must be excluded from userscript while retaining preference compatibility'],
  [!source.includes('90ad34e62bb47572a06e0235696076976d59e9fcf5ab173d9a44689ba01b7d52') && !source.includes('8a04114ba59cc42b47d804d35d1d5c61d746ae4634f41f796768c6e302d39b9e'), 'highlight artifact manifests must be removed when only model preferences are used'],
  [!source.includes('fluent-read-writing-assistant'), 'writing assistant runtime must be excluded from userscript'],
  [!source.includes('fluent-read-vocabulary-reencounter'), 'vocabulary reencounter runtime must be excluded from userscript'],
  [!source.includes('fluent-read-sentence-actions'), 'sentence actions runtime must be excluded from userscript'],
  [!source.includes('fluent:prefill'), 'page-driven New API config bridge must be excluded from userscript'],
  [!source.includes('CHROME_TRANSLATE_OFFSCREEN'), 'Chrome offscreen translator must be excluded from userscript'],
  [!source.includes('FLUENT_READ_OFFSCREEN_READY'), 'extension Offscreen client must be excluded from userscript'],
  [!source.includes('fluent-read-background-dom-runtime'), 'Firefox background DOM host must be excluded from userscript'],
  [!source.includes('LOCAL_TRANSLATION_TRANSLATE'), 'local translation Offscreen transport must be excluded from userscript'],
  [!source.includes('edge-ai-resource-hub'), 'Edge AI Resource Hub must be excluded from userscript'],
  [!source.includes('pdf-figure-lightbox'), 'PDF figure translation UI must be excluded from userscript'],
];

const failure = assertions.find(([passed]) => !passed);
if (failure) throw new Error(`Userscript verification failed: ${failure[1]}`);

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
  [vm.runInContext(`globalThis.browser.sentinel === 'page-browser' && globalThis.chrome.sentinel === 'page-chrome'`, context), 'compatibility prelude must not replace page globals'],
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

const runtimeFailure = runtimeAssertions.find(([passed]) => !passed);
if (runtimeFailure) throw new Error(`Userscript compatibility verification failed: ${runtimeFailure[1]}`);

console.log(`Verified ${path.relative(root, artifactPath)} (${artifactBytes.toLocaleString()} bytes)`);
