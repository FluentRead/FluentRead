/**
 * @file userscript/quickjsWasmPlugin.ts
 * 文件职责：在独立油猴脚本构建期无损压缩 QuickJS 沙箱 WASM 二进制（Zopfli/pako gzip + Base91），避免 Vite 将 503 KiB WASM 以未压缩 Base64（671 KiB）直接内联。
 * 主要内容：精确校验固定版本的 `@jitl/quickjs-wasmfile-release-sync` 浏览器加载器，构建期验证压缩回环字节全等；运行时仅在首次启动自定义脚本沙箱时通过 `inflateBytesWithPako(decodeUserscriptData(...))` 惰性恢复完整 `Uint8Array` 并直接传入 `c.wasmBinary`，规避 `fetch("data:...")` 的 CSP 限制。
 * 模块边界：仅服务 userscript 构建与对应单元测试，不修改 `node_modules` 或扩展构建，不改变 QuickJS 运行语义与许可声明。
 */
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {dirname, resolve} from 'node:path';
import {gunzipSync} from 'node:zlib';
import {normalizePath, type Plugin} from 'vite-userscript';
import {encodeUserscriptData, encodeUserscriptDataCompact} from './buildDataEncoding';
import {gzipLargeStandaloneUserscriptData, gzipStandaloneUserscriptDataBest, gzipUserscriptBuildData} from './buildGzip';

const QUICKJS_BROWSER_LOADER_PATTERN = /@jitl[+/]quickjs-wasmfile-release-sync(?:@[^/]+)?(?:\/node_modules\/@jitl\/quickjs-wasmfile-release-sync)?\/dist\/emscripten-module\.browser\.mjs$/u;
const WASM_BINARY_ASSIGN_MARKER = 'c.wasmBinary&&(A=c.wasmBinary);';
const WASM_URL_EXPRESSION = '(new URL("emscripten-module.wasm",import.meta.url)).href';

export function createUserscriptQuickJsWasmCompressionPlugin(
    root: string,
    enabled: boolean,
    compact = false,
    useStandaloneZopfli = false,
    compressStandalone = gzipLargeStandaloneUserscriptData,
): Plugin {
    return {
        name: 'compress-userscript-quickjs-wasm',
        enforce: 'pre',
        async transform(code, id) {
            if (!enabled || !id.includes('emscripten-module.browser.mjs')) return null;
            const cleanId = normalizePath(id.split('?')[0] ?? id);
            if (!QUICKJS_BROWSER_LOADER_PATTERN.test(cleanId)) return null;
            if (!code.includes(WASM_BINARY_ASSIGN_MARKER) || !code.includes(WASM_URL_EXPRESSION)) {
                throw new Error('QuickJS browser WASM loader changed in userscript build');
            }
            const wasmPath = resolve(dirname(cleanId), 'emscripten-module.wasm');
            const rawWasm = fs.readFileSync(wasmPath);
            const sha256 = createHash('sha256').update(rawWasm).digest('hex');
            let compressedBytes: Uint8Array;
            if (useStandaloneZopfli) {
                if (compressStandalone === gzipLargeStandaloneUserscriptData) {
                    compressedBytes = await gzipStandaloneUserscriptDataBest(rawWasm, root, {
                        minimumSize: 0,
                        variant: 'standalone-quickjs-wasm-pako-vs-zopfli-v1',
                    });
                } else {
                    const baseline = gzipUserscriptBuildData(rawWasm, undefined, true);
                    const candidate = await compressStandalone(rawWasm, root, 0);
                    compressedBytes = candidate.byteLength < baseline.byteLength ? candidate : baseline;
                }
            } else {
                compressedBytes = gzipUserscriptBuildData(rawWasm, undefined, compact);
            }
            if (!Buffer.from(gunzipSync(compressedBytes)).equals(rawWasm)) {
                throw new Error('QuickJS WASM compression verification failed');
            }
            const encoded = compact
                ? encodeUserscriptDataCompact(compressedBytes)
                : encodeUserscriptData(compressedBytes);
            const prelude = [
                `/* Non-code QuickJS WASM binary; sha256 ${sha256}; raw ${rawWasm.byteLength} bytes. */`,
                "import {inflateBytesWithPako as __frInflateQuickJsWasm} from '@/userscript/pakoRuntime';",
                "import {decodeUserscriptData as __frDecodeQuickJsWasm} from '@/userscript/dataEncoding';",
                'let __frQuickJsWasmBytes;',
                `function __frLoadQuickJsWasmBytes() { return __frQuickJsWasmBytes ?? (__frQuickJsWasmBytes = __frInflateQuickJsWasm(__frDecodeQuickJsWasm(${JSON.stringify(encoded)}))); }`,
                '',
            ].join('\n');
            const transformed = code
                .replace(WASM_BINARY_ASSIGN_MARKER, 'A=c.wasmBinary||__frLoadQuickJsWasmBytes();')
                .replace(WASM_URL_EXPRESSION, '"emscripten-module.wasm"');
            return {code: `${prelude}${transformed}`, map: null};
        },
    };
}
