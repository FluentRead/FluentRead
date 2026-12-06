/**
 * @file scripts/testing/dictionary-script-build.ts
 * 文件职责：把词典脚本引擎的固定 WASM 保留为随包资源，并将 QuickJS 同步加载器的动态 `import()` 静态化以兼容 Chrome/Edge MV3 Service Worker。
 * 主要内容：仅适配固定 QuickJS 浏览器加载器的默认文件定位表达式与同步加载入口，原样交付算法和许可；表达式变化立即失败。
 * 模块边界：构建期静态资源装配，不下载或修改引擎、不改变 CSP、不执行用户脚本。
 */
import {resolve} from 'node:path';
export function dictionaryScriptBuildPlugin() {
    return {name: 'fluentread-dictionary-script-wasm', enforce: 'pre' as const, transform(code: string, id: string) {
        const normalized = id.replaceAll('\\', '/');
        if (/quickjs-wasmfile-release-sync\/dist\/emscripten-module\.browser\.mjs$/.test(normalized)) {
            const expression = '(new URL("emscripten-module.wasm",import.meta.url)).href';
            if (!code.includes(expression)) throw new Error('QuickJS browser WASM loader changed');
            return {code: code.replace(expression, '(globalThis.location.origin+"/dictionary/quickjs.wasm")'), map: null};
        }
        if (/quickjs-wasmfile-release-sync\/dist\/index\.mjs$/.test(normalized)) {
            const ffiExpr = 'import("./ffi.mjs").then(mod=>mod.QuickJSFFI)';
            const modExpr = 'import("@jitl/quickjs-wasmfile-release-sync/emscripten-module").then(mod=>mod.default)';
            if (!code.includes(ffiExpr) || !code.includes(modExpr)) {
                throw new Error('QuickJS release-sync variant loader changed');
            }
            const prefix = 'import {QuickJSFFI as __frQuickJsFfi} from "./ffi.mjs";\n'
                + 'import __frQuickJsEmscripten from "@jitl/quickjs-wasmfile-release-sync/emscripten-module";\n';
            return {
                code: prefix + code
                    .replace(ffiExpr, 'Promise.resolve(__frQuickJsFfi)')
                    .replace(modExpr, 'Promise.resolve(__frQuickJsEmscripten)'),
                map: null,
            };
        }
        if (/quickjs-emscripten-core\/dist\/index\.mjs$/.test(normalized)) {
            const syncModuleExpr = 'import("./module-ES6BEMUI.mjs").then(smartUnwrap)';
            if (!code.includes(syncModuleExpr)) {
                throw new Error('QuickJS core sync module loader changed');
            }
            const prefix = 'import * as __frQuickJsSyncModule from "./module-ES6BEMUI.mjs";\n';
            return {
                code: prefix + code.replace(syncModuleExpr, 'Promise.resolve(__frQuickJsSyncModule)'),
                map: null,
            };
        }
        return null;
    }};
}
export function dictionaryScriptAssets(root: string): {absoluteSrc: string; relativeDest: string}[] {
    return [
        {absoluteSrc: resolve(root, 'node_modules/@jitl/quickjs-wasmfile-release-sync/dist/emscripten-module.wasm'), relativeDest: 'dictionary/quickjs.wasm'},
        ...['quickjs-emscripten-core', '@jitl/quickjs-wasmfile-release-sync', 'lzo1x'].map(name => ({absoluteSrc: resolve(root, 'node_modules', name, 'LICENSE'), relativeDest: `third-party-notices/${name.replaceAll('/', '-')}-MIT.txt`})),
    ];
}
