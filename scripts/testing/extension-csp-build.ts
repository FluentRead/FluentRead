import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {Plugin} from 'vite';
import {compactPdfWorkerLookupTables} from '../wasm/pdf-worker-tables-slim-build';

const PROJECT_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const DEFAULT_CSP_CACHE_DIR = resolve(PROJECT_ROOT, '.wxt/cache/extension-csp');
let cachedCspCodeHash: string | undefined;

function getCspCodeHash(): string {
    if (cachedCspCodeHash === undefined) {
        const selfBytes = fs.readFileSync(fileURLToPath(import.meta.url));
        const tablesBytes = fs.readFileSync(resolve(PROJECT_ROOT, 'scripts/wasm/pdf-worker-tables-slim-build.ts'));
        cachedCspCodeHash = createHash('sha256')
            .update(selfBytes)
            .update('\0')
            .update(tablesBytes)
            .digest('hex')
            .slice(0, 16);
    }
    return cachedCspCodeHash;
}

function sha256Hex(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

function isEnoentError(error: unknown): boolean {
    return typeof error === 'object' && error !== null && (error as {code?: unknown}).code === 'ENOENT';
}

function writeAtomicUtf8(targetPath: string, content: string): void {
    const tempPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
    try {
        fs.writeFileSync(tempPath, content, 'utf8');
        fs.renameSync(tempPath, targetPath);
    } catch (error) {
        fs.rmSync(tempPath, {force: true});
        throw error;
    }
}

function readCachedWorkerSource(cacheDir: string, baseName: string): string | null {
    const dataPath = resolve(cacheDir, `${baseName}.mjs`);
    const metaPath = resolve(cacheDir, `${baseName}.meta.json`);
    let rawMeta: string;
    let content: string;
    try {
        rawMeta = fs.readFileSync(metaPath, 'utf8');
        content = fs.readFileSync(dataPath, 'utf8');
    } catch (error) {
        if (isEnoentError(error)) return null;
        throw error;
    }
    let meta: {sha256?: unknown};
    try {
        meta = JSON.parse(rawMeta) as {sha256?: unknown};
    } catch {
        return null;
    }
    if (typeof meta.sha256 !== 'string') return null;
    return sha256Hex(content) === meta.sha256 ? content : null;
}

function writeCachedWorkerSource(cacheDir: string, baseName: string, content: string): void {
    fs.mkdirSync(cacheDir, {recursive: true});
    writeAtomicUtf8(resolve(cacheDir, `${baseName}.mjs`), content);
    writeAtomicUtf8(resolve(cacheDir, `${baseName}.meta.json`), JSON.stringify({sha256: sha256Hex(content)}));
}

export interface ExtensionCspBuildPluginOptions {
    readonly cacheDir?: string;
}

/**
 * 固定版本依赖的扩展 CSP 适配。原始依赖、许可证及 WASM 字节保持不变；只在构建副本中
 * 使用现代浏览器原生全局与现有解释执行分支，避免发布包携带字符串代码执行入口。
 * 每个完整输入均锁定 SHA-256；上游升级须重新审查，不能猜测替换压缩后的任意代码。
 */
const SOURCE_SHA256 = {
    'jszip': 'acc7e41455a80765b5fd9c7ee1b8078a6d160bbbca455aeae854de65c947d59e',
    'pdfjs-main': '2792b7c390ad6d5f4245d326b70deebbc990fa4bcac691412f6df886abb9e867',
    'pdfjs-worker': 'b4c8353ded0d88d2e2009574a29eb4e0c3ff7e942ecdf51ef5f71566a9667f31',
    'pdfjs-modern-worker': '1e64c8240e54735ec5913b37acd5134747799cb8c6bb3777c70adbc01232d2aa',
    'fontkit': '62ad9c769e6a7a9028b0c711504908f0a231955b39619aaabd56dd4eabe800be',
    'lodash-root': 'df58ff96c454ca91ace20d20e6af49b354c70dfba7e737adc00cd23e8ff77168',
    'onnx-asyncify': '5959c6733039619c9af710d8e1bae8d6e84402787990637be987c2b1bd6c5fa9',
    'onnx-jspi': '0cc011001c75c3d5dfdabbd1e1377d1968fa9759afd20729032e229433df5cd8',
    'vue-runtime-dom': '2508d0da22861932935411af6e455270459cbcf2f54f450a5b47e4fad22ddf8c',
} as const;
export type ExtensionVendorSource = keyof typeof SOURCE_SHA256;

function replaceOnce(source: string, before: string, after: string): string {
    if (source.split(before).length !== 2) throw new Error('Missing or ambiguous extension CSP patch match');
    return source.replace(before, after);
}

/**
 * 根据固定 glue 的输入/输出契约独立实现静态闭包，不再生成函数源码。对照上游非 JIT
 * 入口核对调用种类：https://github.com/emscripten-core/emscripten/blob/main/src/lib/libemval.js
 * 保留方法 this、构造、cast、类型转换及析构引用；函数调用使用 undefined 保留原 JIT 的 this。
 */
const ONNX_INVOKER = `function Pb(a,b,c){var [d,...e]=Jg(a,b>>>0);var f=d.Sc.bind(d),h=e.map(m=>m.Rc.bind(m)),isVoid=d.ee;
var k=function(handle,methodName,destructorsRef,args){
var receiver,target;if(c===0||c===2)target=R(handle);else if(c===1){receiver=R(handle);target=receiver[Mg(methodName)]}
var values=h.map((read,index)=>read(args+8*index)),result;
switch(c){case 0:result=Reflect.apply(target,undefined,values);break;
case 1:result=Reflect.apply(target,receiver,values);break;
case 2:result=Reflect.construct(target,values);break;
case 3:result=values[values.length-1];break;
default:throw new Error('Unsupported Emscripten invocation kind');}
if(!isVoid)return Kg(f,destructorsRef,result);
};
return Ig(Object.defineProperty(k,"name",{value:\`methodCaller<(\${e.map(m=>m.name)}) => \${d.name}>\`}))}`;

const ONNX_JSPI_INVOKER = `function Db(a,b,c){var [d,...e]=Ge(a,b>>>0);var f=d.l.bind(d),h=e.map(m=>m.j.bind(m)),isVoid=d.J;
var k=function(handle,methodName,destructorsRef,args){
var receiver,target;if(c===0||c===2)target=R(handle);else if(c===1){receiver=R(handle);target=receiver[Je(methodName)]}
var values=h.map((read,index)=>read(args+8*index)),result;
switch(c){case 0:result=Reflect.apply(target,undefined,values);break;
case 1:result=Reflect.apply(target,receiver,values);break;
case 2:result=Reflect.construct(target,values);break;
case 3:result=values[values.length-1];break;
default:throw new Error('Unsupported Emscripten invocation kind');}
if(!isVoid)return He(f,destructorsRef,result);
};
return Fe(Object.defineProperty(k,"name",{value:\`methodCaller<(\${e.map(m=>m.name)}) => \${d.name}>\`}))}`;

export function patchExtensionVendorSource(kind: ExtensionVendorSource, original: string): string {
    if (createHash('sha256').update(original).digest('hex') !== SOURCE_SHA256[kind]) {
        throw new Error(`Unsupported ${kind} source: review extension CSP packaging before upgrading`);
    }
    let source = original;
    switch (kind) {
        case 'lodash-root':
            return replaceOnce(source, "Function('return this')()", 'globalThis');
        case 'jszip':
            // JSZip 自身只传函数；不支持历史 setImmediate 字符串回调，避免将字符串编译成代码。
            return replaceOnce(source, '"function"!=typeof e&&(e=new Function(""+e));',
                'if("function"!=typeof e)throw new TypeError("setImmediate callback must be a function");');
        case 'pdfjs-main':
            // PDF.js 6 已移除字符串代码生成；旧浏览器 polyfill 的全局回退替换为原生全局。
            return replaceOnce(source, "Function('return this')()", 'globalThis');
        case 'pdfjs-worker':
            source = replaceOnce(source, 'Function("return this")()', 'globalThis');
            // 保留 PostScript 解释执行策略。图片解码仍可使用预编译的本地 WASM。
            source = replaceOnce(source, 'try{if(e.useWasm){const e=buildPostScriptWasmFunction(s,a,r);if(e)return setArity(e,i,o)}}catch{}warn("Failed to compile PostScript function to wasm, falling back to JS");', '');
            return replaceOnce(source, ':PSStackBasedInterpreter.build(r,t,n)}(s,a,r),i,o)', ':PSStackBasedInterpreter.build(r,t,n)}(s,a,r,!0),i,o)');
        case 'pdfjs-modern-worker': {
            // 现代 PDF.js 6 Worker 无 Function() 调用；固定 PostScript 走解释执行，图片解码保留预编译本地 WASM；
            // 不裁剪内部函数/类范围以免破坏 calculateMD5 等跨子系统引用，仅对静态查找表做 100% 无损紧凑编码。
            source = replaceOnce(source, 'try{if(e.useWasm){const e=buildPostScriptWasmFunction(r,n,s);if(e)return setArity(e,i,o)}}catch{}warn("Failed to compile PostScript function to wasm, falling back to JS");', '');
            source = replaceOnce(source, ':PSStackBasedInterpreter.build(s,t,a)}(r,n,s),i,o)', ':PSStackBasedInterpreter.build(s,t,a)}(r,n,s,!0),i,o)');
            return compactPdfWorkerLookupTables(source);
        }
        case 'fontkit':
            source = replaceOnce(source, "bound = Function('binder', 'return function (' + boundArgs.join(',') + '){ return binder.apply(this,arguments); }')(binder);",
                "bound = function () { return binder.apply(this, arguments); };\n  Object.defineProperty(bound, 'length', {value: boundLength});");
            // get-intrinsic 的内部兼容表不对外导出，fontkit 不使用 eval intrinsic。
            return replaceOnce(source, "'%eval%': eval,", "'%eval%': undefined$1,");
        case 'onnx-asyncify': {
            const start = source.indexOf('function Pb(a,b,c){');
            const end = source.indexOf('function Rb(a,b){', start);
            if (start < 0 || end < 0) throw new Error('Missing pinned ONNX method invoker');
            return source.slice(0, start) + ONNX_INVOKER + source.slice(end);
        }
        case 'onnx-jspi': {
            const start = source.indexOf('function Db(a,b,c){');
            const end = source.indexOf('function Fb(a,b){', start);
            if (start < 0 || end < 0) throw new Error('Missing pinned ONNX JSPI method invoker');
            return source.slice(0, start) + ONNX_JSPI_INVOKER + source.slice(end);
        }
        case 'vue-runtime-dom':
            // 宿主页面配置 strict trusted-types 白名单时（如 Outlook/YouTube/Google 应用），
            // 内容脚本导入 Vue 运行时即调用 window.trustedTypes.createPolicy('vue') 会向 chrome://extensions
            // 记录硬性 CSP 违规错误；移除该模块初始化调用，同时内容脚本侧禁用 hoistStatic 字符串化以杜绝 innerHTML 写入。
            return replaceOnce(
                source,
                'let policy = void 0;\n'
                + 'const tt = typeof window !== "undefined" && window.trustedTypes;\n'
                + 'if (tt) {\n'
                + '  try {\n'
                + '    policy = /* @__PURE__ */ tt.createPolicy("vue", {\n'
                + '      createHTML: (val) => val\n'
                + '    });\n'
                + '  } catch (e) {\n'
                + '    !!(process.env.NODE_ENV !== "production") && warn(`Error creating trusted types policy: ${e}`);\n'
                + '  }\n'
                + '}\n'
                + 'const unsafeToTrustedHTML = policy ? (val) => policy.createHTML(val) : (val) => val;',
                'const unsafeToTrustedHTML = (val) => val;',
            );
    }
}

/** WXT 构建内的模块与 ?url worker 资源均适配；不改 node_modules 或源码仓库中的 vendor。 */
export function extensionCspBuildPlugin(options: ExtensionCspBuildPluginOptions = {}): Plugin {
    const cacheDir = options.cacheDir ?? DEFAULT_CSP_CACHE_DIR;
    const memoryWorkerCache = new Map<string, string>();
    const workerReferences = new Set<string>();
    const retainedReferences = new Set<string>();
    return {
        name: 'fluentread-extension-csp-vendor',
        enforce: 'pre',
        apply: 'build',
        buildStart() {
            workerReferences.clear();
            retainedReferences.clear();
        },
        load(id) {
            const file = id.split('?')[0].replace(/\\/g, '/');
            const isLegacyWorker = /(?:^|\/)pdfjs-dist\/legacy\/build\/pdf\.worker\.min\.mjs$/.test(file);
            const isModernWorker = /(?:^|\/)pdfjs-dist\/build\/pdf\.worker\.min\.mjs$/.test(file);
            if ((!isLegacyWorker && !isModernWorker)
                || !new URLSearchParams(id.split('?')[1] ?? '').has('url')) return;
            const kind: ExtensionVendorSource = isModernWorker ? 'pdfjs-modern-worker' : 'pdfjs-worker';
            const raw = fs.readFileSync(file, 'utf8');
            const srcSha256 = sha256Hex(raw);
            if (srcSha256 !== SOURCE_SHA256[kind]) {
                throw new Error(`Unsupported ${kind} source: review extension CSP packaging before upgrading`);
            }
            const cacheKey = createHash('sha256')
                .update(kind)
                .update('\0')
                .update(srcSha256)
                .update('\0')
                .update(getCspCodeHash())
                .digest('hex')
                .slice(0, 24);
            const baseName = `${kind}-${cacheKey}`;
            let source = memoryWorkerCache.get(baseName);
            if (source === undefined) {
                const diskCached = readCachedWorkerSource(cacheDir, baseName);
                if (diskCached !== null) {
                    source = diskCached;
                } else {
                    source = patchExtensionVendorSource(kind, raw);
                    writeCachedWorkerSource(cacheDir, baseName, source);
                }
                memoryWorkerCache.set(baseName, source);
            }
            const reference = this.emitFile({type: 'asset', fileName: 'assets/pdf.worker.min.mjs', source});
            workerReferences.add(reference);
            return `export default import.meta.ROLLUP_FILE_URL_${reference};`;
        },
        resolveFileUrl({referenceId}) {
            if (workerReferences.has(referenceId)) retainedReferences.add(referenceId);
            return null;
        },
        generateBundle(_options, bundle) {
            // Rolldown 会保留被摇树删除的 URL 对应的资产。只输出实际解析 URL 的入口所需副本。
            for (const reference of workerReferences) {
                if (!retainedReferences.has(reference)) delete bundle[this.getFileName(reference)];
            }
            retainedReferences.clear();
        },
        transform(source, id) {
            if (id.includes('\0') || id.includes('?')) return;
            const file = id.replace(/\\/g, '/');
            const modules: [RegExp, ExtensionVendorSource][] = [
                [/(?:^|\/)jszip\/dist\/jszip\.min\.js$/, 'jszip'],
                [/(?:^|\/)pdfjs-dist\/legacy\/build\/pdf\.mjs$/, 'pdfjs-main'],
                [/(?:^|\/)@pdf-lib\/fontkit\/dist\/fontkit\.es\.js$/, 'fontkit'],
                [/(?:^|\/)lodash-es\/_root\.js$/, 'lodash-root'],
                [/(?:^|\/)@vue\/runtime-dom\/dist\/runtime-dom\.esm-bundler\.js$/, 'vue-runtime-dom'],
            ];
            const match = modules.find(([pattern]) => pattern.test(file));
            if (match) return {code: patchExtensionVendorSource(match[1], source), map: null};
        },
    };
}
