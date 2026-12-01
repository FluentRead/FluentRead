import fs from 'node:fs';
import path from 'node:path';
import {patchExtensionVendorSource} from '../testing/extension-csp-build';

/** 仅适配锁定依赖的浏览器 stderr 出口，保留 vendor 文件和 WASM 二进制原样。 */
export function instrumentWasmDiagnostics(source: string, runtime: 'onnx', adapter: string): string {
    const factory = /(?:async function\(moduleArg = \{\}\) \{|async function ortWasmThreaded\(moduleArg=\{\}\)\{)/g;
    const stderr = 'console.error.bind(console)';
    // 格式变化必须在构建时失败，避免升级后静默失去分级或替换错误位置。
    if ([...source.matchAll(factory)].length !== 1 || source.split(stderr).length !== 2) {
        throw new Error(`Unsupported ${runtime} WASM diagnostic glue`);
    }
    const result = source.replace(factory, match => `${match}\n${adapter}\n`).replace(stderr, 'fluentReadWasmStderr');
    // ORT 的 pthread 分支还有单独的 stderr 转发；只改 vendor 源中的出口，不能改适配器本身。
    return result.replace(/console\.error\(([a-z])\)/g, 'fluentReadWasmStderr($1)');
}

export function packageWasmDiagnostics(root: string, sourcePath: string, fileName: string, runtime: 'onnx'): string {
    const adapter = fs.readFileSync(path.resolve(root, 'scripts/wasm/diagnostics.js'), 'utf8');
    const original = fs.readFileSync(sourcePath, 'utf8');
    const source = fileName === 'ort-wasm-simd-threaded.jspi.mjs'
        ? patchExtensionVendorSource('onnx-jspi', original)
        : fileName === 'ort-wasm-simd-threaded.asyncify.mjs'
            ? patchExtensionVendorSource('onnx-asyncify', original)
            : original;
    const output = path.resolve(root, '.wxt/packaged-wasm', fileName);
    fs.mkdirSync(path.dirname(output), {recursive: true});
    fs.writeFileSync(output, instrumentWasmDiagnostics(source, runtime, adapter));
    return output;
}

/** 为经 `-sDYNAMIC_EXECUTION=0` 编译且已通过 CSP 校验的自定义最小化 ONNX `.mjs` 胶水注入 stderr 诊断分级适配器。 */
export function packageOverrideOnnxDiagnostics(root: string, sourcePath: string, fileName: string): string {
    const adapter = fs.readFileSync(path.resolve(root, 'scripts/wasm/diagnostics.js'), 'utf8');
    const original = fs.readFileSync(sourcePath, 'utf8');
    const output = path.resolve(root, '.wxt/packaged-wasm', `override-${fileName}`);
    fs.mkdirSync(path.dirname(output), {recursive: true});
    fs.writeFileSync(output, instrumentWasmDiagnostics(original, 'onnx', adapter));
    return output;
}
