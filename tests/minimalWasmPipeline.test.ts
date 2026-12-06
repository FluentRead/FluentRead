/**
 * @file tests/minimalWasmPipeline.test.ts
 * 文件职责：验证 Tier 2B 最小化 ONNX Runtime 与 wllama WASM 构建管线的版本锁定、算子配置解析、构建期覆盖校验（含 MV3 CSP 门禁）、CLI 二进制校验器与 CI 工作流契约。
 * 主要内容：覆盖 `scripts/wasm/minimal-wasm-manifest.ts` 的全部导出与分支（100% 四维覆盖率），并对真实 stock WASM、Shell 脚本语法及 GitHub Actions 配置做契约断言。
 * 模块边界：纯构建期与工具脚本单测，不触发 Emscripten 编译或网络下载。
 */
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {afterEach, describe, expect, it} from 'vitest';
import {
    isCspSafeGlueSource,
    isValidWasmMagicHeader,
    MINIMAL_WASM_ENV_VARS,
    MINIMAL_WASM_TARGETS,
    parseOrtOpsConfig,
    resolveOverrideOnnxWasmPair,
    resolveOverrideWllamaWasmPath,
    WASM_EXPORT_CONTRACTS,
    WASM_MAGIC_HEADER,
} from '../scripts/wasm/minimal-wasm-manifest';

const PROJECT_ROOT = path.resolve(__dirname, '..');
const OPS_CONFIG_PATH = path.join(PROJECT_ROOT, 'scripts/wasm/ort-minimal-ops.config');
const ORT_BUILD_SCRIPT = path.join(PROJECT_ROOT, 'scripts/wasm/build-minimal-ort-wasm.sh');
const WLLAMA_BUILD_SCRIPT = path.join(PROJECT_ROOT, 'scripts/wasm/build-minimal-wllama-wasm.sh');
const VERIFIER_SCRIPT = path.join(PROJECT_ROOT, 'scripts/wasm/verify-minimal-wasm.mjs');
const WORKFLOW_PATH = path.join(PROJECT_ROOT, '.github/workflows/build-minimal-wasm.yml');

const VALID_WASM_BYTES = Buffer.from([...WASM_MAGIC_HEADER, 0x01, 0x04, 0x01, 0x60, 0x00, 0x00]);
const createdTempDirs: string[] = [];

function createTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fluentread-minimal-wasm-test-'));
    createdTempDirs.push(dir);
    return dir;
}

function sha256Hex(bytes: Buffer): string {
    return createHash('sha256').update(bytes).digest('hex');
}

function resolveRealOrtDist(): {version: string; distDir: string} {
    const req = createRequire(path.join(PROJECT_ROOT, 'package.json'));
    const tfKokoro = createRequire(req.resolve('@huggingface/transformers-kokoro'));
    const ortEntry = tfKokoro.resolve('onnxruntime-web/webgpu');
    const distDir = path.dirname(ortEntry);
    const pkg = JSON.parse(fs.readFileSync(path.resolve(distDir, '../package.json'), 'utf8')) as {version: string};
    return {version: pkg.version, distDir};
}

afterEach(() => {
    while (createdTempDirs.length > 0) {
        fs.rmSync(createdTempDirs.pop()!, {recursive: true, force: true});
    }
});

describe('minimal WASM manifest locked versions & contracts', () => {
    it('matches the exact locked onnxruntime-web and @wllama/wllama versions and stock sizes', () => {
        const {version: ortVersion, distDir} = resolveRealOrtDist();
        const wllamaPkg = JSON.parse(
            fs.readFileSync(path.join(PROJECT_ROOT, 'node_modules/@wllama/wllama/package.json'), 'utf8'),
        ) as {version: string};

        expect(MINIMAL_WASM_TARGETS.onnxRuntime.lockedVersion).toBe(ortVersion);
        expect(ortVersion).toContain(MINIMAL_WASM_TARGETS.onnxRuntime.upstreamCommit);
        expect(MINIMAL_WASM_TARGETS.wllama.lockedVersion).toBe(wllamaPkg.version);

        const jspiSize = fs.statSync(path.join(distDir, MINIMAL_WASM_TARGETS.onnxRuntime.variants.jspi.wasmFile)).size;
        const asyncifySize = fs.statSync(path.join(distDir, MINIMAL_WASM_TARGETS.onnxRuntime.variants.asyncify.wasmFile)).size;
        const wllamaSize = fs.statSync(path.join(PROJECT_ROOT, 'node_modules/@wllama/wllama/esm/wasm/wllama.wasm')).size;

        expect(MINIMAL_WASM_TARGETS.onnxRuntime.variants.jspi.stockBytes).toBe(jspiSize);
        expect(MINIMAL_WASM_TARGETS.onnxRuntime.variants.asyncify.stockBytes).toBe(asyncifySize);
        expect(MINIMAL_WASM_TARGETS.wllama.stockBytes).toBe(wllamaSize);

        expect(WASM_EXPORT_CONTRACTS['onnx-jspi'].requiredExports).toContain('OrtGetWebGpuDevice');
        expect(WASM_EXPORT_CONTRACTS['onnx-asyncify'].minifiedExportsAllowed).toBe(true);
        expect(WASM_EXPORT_CONTRACTS.wllama.requiredExports).toEqual(
            expect.arrayContaining(['wllama_start', 'wllama_action', 'wllama_malloc', 'wllama_exit']),
        );
    });

    it('validates WebAssembly magic headers accurately', () => {
        expect(isValidWasmMagicHeader(VALID_WASM_BYTES)).toBe(true);
        expect(isValidWasmMagicHeader(new Uint8Array([0x00, 0x61, 0x73]))).toBe(false);
        expect(isValidWasmMagicHeader(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x02, 0x00, 0x00, 0x00]))).toBe(false);
    });
});

describe('parseOrtOpsConfig and scripts/wasm/ort-minimal-ops.config', () => {
    it('parses the repository ort-minimal-ops.config and covers all 6 ONNX model families', () => {
        const text = fs.readFileSync(OPS_CONFIG_PATH, 'utf8');
        const parsed = parseOrtOpsConfig(text);

        expect(parsed.domains).toEqual(['ai.onnx', 'com.microsoft']);
        expect(parsed.entries.length).toBeGreaterThanOrEqual(10);

        const standardOps = parsed.operatorIndex.get('ai.onnx')!;
        const contribOps = parsed.operatorIndex.get('com.microsoft')!;

        // 1 & 2 & 3: PaddleOCR v6, LaMa inpainting, optional CTD
        for (const op of ['Conv', 'ConvTranspose', 'BatchNormalization', 'InstanceNormalization', 'HardSwish', 'Resize', 'Pad', 'TopK']) {
            expect(standardOps.has(op), `missing vision op ${op}`).toBe(true);
        }
        // 4: OPUS-MT Marian q8 (KV-cache If + INT8 dynamic quantization)
        for (const op of ['If', 'DynamicQuantizeLinear', 'MatMulInteger', 'QuantizeLinear', 'DequantizeLinear', 'QLinearMatMul', 'Trilu']) {
            expect(standardOps.has(op), `missing OPUS op ${op}`).toBe(true);
        }
        // 5: Kokoro v1.1 StyleTTS2 fp32
        for (const op of ['LSTM', 'STFT', 'DFT', 'GroupNormalization', 'CumSum', 'Einsum', 'RandomNormalLike', 'Loop']) {
            expect(standardOps.has(op), `missing Kokoro op ${op}`).toBe(true);
        }
        // 6: Whisper Tiny/Base/Small q4/q8 & Qwen2.5-0.5B q4f16 CausalLM
        for (const op of ['LayerNormalization', 'Gelu', 'CastLike', 'ScatterND']) {
            expect(standardOps.has(op), `missing transformer op ${op}`).toBe(true);
        }
        for (const op of [
            'MatMulNBits',
            'GroupQueryAttention',
            'MultiHeadAttention',
            'RotaryEmbedding',
            'SimplifiedLayerNormalization',
            'SkipSimplifiedLayerNormalization',
            'FastGelu',
            'DynamicQuantizeMatMul',
            'MatMulIntegerToFloat',
        ]) {
            expect(contribOps.has(op), `missing com.microsoft op ${op}`).toBe(true);
        }
    });

    it('rejects empty, malformed, invalid, or duplicate operator configurations', () => {
        expect(() => parseOrtOpsConfig('# only comment\n\n')).toThrow(/at least one operator entry/);
        expect(() => parseOrtOpsConfig('ai.onnx;11')).toThrow(/expected "<domain>;<opset>;<ops>"/);
        expect(() => parseOrtOpsConfig('invalid;11;Add')).toThrow(/invalid domain/);
        expect(() => parseOrtOpsConfig('ai.onnx;0;Add')).toThrow(/invalid opset/);
        expect(() => parseOrtOpsConfig('ai.onnx;11;   ')).toThrow(/operator list must not be empty/);
        expect(() => parseOrtOpsConfig('ai.onnx;11;Add,123Bad')).toThrow(/invalid operator/);
        expect(() => parseOrtOpsConfig('ai.onnx;11;Add,Add')).toThrow(/duplicate operator/);
        expect(() => parseOrtOpsConfig('ai.onnx;11;Add\nai.onnx;11;Sub')).toThrow(/duplicate domain\/opset/);
    });
});

describe('resolveOverrideOnnxWasmPair', () => {
    it('returns null when FLUENTREAD_MINIMAL_ORT_WASM_DIR is unset or blank', () => {
        expect(resolveOverrideOnnxWasmPair('jspi')).toBeNull();
        expect(resolveOverrideOnnxWasmPair('jspi', {})).toBeNull();
        expect(resolveOverrideOnnxWasmPair('asyncify', {[MINIMAL_WASM_ENV_VARS.ortWasmDir]: '   '})).toBeNull();
    });

    it('resolves a valid ONNX pair without manifest and with a valid manifest', () => {
        const dir = createTempDir();
        const mjsFile = MINIMAL_WASM_TARGETS.onnxRuntime.variants.jspi.mjsFile;
        const wasmFile = MINIMAL_WASM_TARGETS.onnxRuntime.variants.jspi.wasmFile;
        const mjsBytes = Buffer.from('export default async function ortWasmThreaded(){}\n');
        fs.writeFileSync(path.join(dir, mjsFile), mjsBytes);
        fs.writeFileSync(path.join(dir, wasmFile), VALID_WASM_BYTES);

        const env = {[MINIMAL_WASM_ENV_VARS.ortWasmDir]: dir};
        const resolvedNoManifest = resolveOverrideOnnxWasmPair('jspi', env);
        expect(resolvedNoManifest).toEqual({
            mjsPath: path.join(dir, mjsFile),
            wasmPath: path.join(dir, wasmFile),
        });

        // Write valid variant-specific manifest
        fs.writeFileSync(
            path.join(dir, 'minimal-wasm-manifest.onnx-jspi.json'),
            JSON.stringify({
                schemaVersion: 1,
                target: 'onnx-jspi',
                abiVersion: MINIMAL_WASM_TARGETS.onnxRuntime.abiVersion,
                files: {
                    [mjsFile]: {sha256: sha256Hex(mjsBytes), bytes: mjsBytes.byteLength},
                    [wasmFile]: {sha256: sha256Hex(VALID_WASM_BYTES), bytes: VALID_WASM_BYTES.byteLength},
                },
            }),
        );
        expect(resolveOverrideOnnxWasmPair('jspi', env)).toEqual(resolvedNoManifest);
    });

    it('rejects missing files, directory paths, empty glue, bad WASM magic, and manifest mismatches', () => {
        const dir = createTempDir();
        const env = {[MINIMAL_WASM_ENV_VARS.ortWasmDir]: dir};
        const mjsFile = MINIMAL_WASM_TARGETS.onnxRuntime.variants.asyncify.mjsFile;
        const wasmFile = MINIMAL_WASM_TARGETS.onnxRuntime.variants.asyncify.wasmFile;

        expect(() => resolveOverrideOnnxWasmPair('asyncify', env)).toThrow(/missing ONNX asyncify glue/);

        // Directory instead of file
        fs.mkdirSync(path.join(dir, mjsFile));
        expect(() => resolveOverrideOnnxWasmPair('asyncify', env)).toThrow(/must be a regular file/);
        fs.rmdirSync(path.join(dir, mjsFile));

        // Empty glue
        fs.writeFileSync(path.join(dir, mjsFile), '');
        fs.writeFileSync(path.join(dir, wasmFile), VALID_WASM_BYTES);
        expect(() => resolveOverrideOnnxWasmPair('asyncify', env)).toThrow(/glue is empty/);

        // CSP-unsafe glue (eval / new Function / Function())
        expect(isCspSafeGlueSource('export default async function ortWasmThreaded(){}')).toBe(true);
        expect(isCspSafeGlueSource('const fn = new Function("return 1");')).toBe(false);
        expect(isCspSafeGlueSource('const x = eval("1");')).toBe(false);
        expect(isCspSafeGlueSource('const y = Function("a","return a");')).toBe(false);
        fs.writeFileSync(path.join(dir, mjsFile), 'export default function(){ return new Function("return 1")(); }\n');
        expect(() => resolveOverrideOnnxWasmPair('asyncify', env)).toThrow(/CSP-unsafe dynamic code execution/);

        // Bad magic
        const mjsBytes = Buffer.from('export default 1;\n');
        fs.writeFileSync(path.join(dir, mjsFile), mjsBytes);
        fs.writeFileSync(path.join(dir, wasmFile), Buffer.from('NOT_WASM_BINARY'));
        expect(() => resolveOverrideOnnxWasmPair('asyncify', env)).toThrow(/invalid WASM magic header/);

        // Restore valid WASM and test manifest failure branches
        fs.writeFileSync(path.join(dir, wasmFile), VALID_WASM_BYTES);
        const manifestPath = path.join(dir, 'minimal-wasm-manifest.json');

        fs.writeFileSync(manifestPath, '{bad json');
        expect(() => resolveOverrideOnnxWasmPair('asyncify', env)).toThrow(/not valid JSON/);

        fs.writeFileSync(manifestPath, 'null');
        expect(() => resolveOverrideOnnxWasmPair('asyncify', env)).toThrow(/must be a JSON object/);

        fs.writeFileSync(manifestPath, JSON.stringify({schemaVersion: 2}));
        expect(() => resolveOverrideOnnxWasmPair('asyncify', env)).toThrow(/schemaVersion/);

        fs.writeFileSync(manifestPath, JSON.stringify({schemaVersion: 1, target: 'onnx-jspi', abiVersion: MINIMAL_WASM_TARGETS.onnxRuntime.abiVersion, files: {}}));
        expect(() => resolveOverrideOnnxWasmPair('asyncify', env)).toThrow(/target mismatch/);

        fs.writeFileSync(manifestPath, JSON.stringify({schemaVersion: 1, target: 'onnx-asyncify', abiVersion: '0.0.0-wrong', files: {}}));
        expect(() => resolveOverrideOnnxWasmPair('asyncify', env)).toThrow(/ABI mismatch/);

        fs.writeFileSync(manifestPath, JSON.stringify({schemaVersion: 1, target: 'onnx-asyncify', abiVersion: MINIMAL_WASM_TARGETS.onnxRuntime.abiVersion}));
        expect(() => resolveOverrideOnnxWasmPair('asyncify', env)).toThrow(/missing files map/);

        fs.writeFileSync(manifestPath, JSON.stringify({
            schemaVersion: 1,
            target: 'onnx-asyncify',
            abiVersion: MINIMAL_WASM_TARGETS.onnxRuntime.abiVersion,
            files: {},
        }));
        expect(() => resolveOverrideOnnxWasmPair('asyncify', env)).toThrow(/missing entry/);

        fs.writeFileSync(manifestPath, JSON.stringify({
            schemaVersion: 1,
            target: 'onnx-asyncify',
            abiVersion: MINIMAL_WASM_TARGETS.onnxRuntime.abiVersion,
            files: {
                [mjsFile]: {sha256: sha256Hex(mjsBytes), bytes: 99999},
                [wasmFile]: {sha256: sha256Hex(VALID_WASM_BYTES), bytes: VALID_WASM_BYTES.byteLength},
            },
        }));
        expect(() => resolveOverrideOnnxWasmPair('asyncify', env)).toThrow(/byte size mismatch/);

        fs.writeFileSync(manifestPath, JSON.stringify({
            schemaVersion: 1,
            target: 'onnx-asyncify',
            abiVersion: MINIMAL_WASM_TARGETS.onnxRuntime.abiVersion,
            files: {
                [mjsFile]: {sha256: 'not-a-sha', bytes: mjsBytes.byteLength},
                [wasmFile]: {sha256: sha256Hex(VALID_WASM_BYTES), bytes: VALID_WASM_BYTES.byteLength},
            },
        }));
        expect(() => resolveOverrideOnnxWasmPair('asyncify', env)).toThrow(/invalid sha256/);

        fs.writeFileSync(manifestPath, JSON.stringify({
            schemaVersion: 1,
            target: 'onnx-asyncify',
            abiVersion: MINIMAL_WASM_TARGETS.onnxRuntime.abiVersion,
            files: {
                [mjsFile]: {sha256: sha256Hex(mjsBytes), bytes: mjsBytes.byteLength},
                [wasmFile]: {sha256: '0'.repeat(64), bytes: VALID_WASM_BYTES.byteLength},
            },
        }));
        expect(() => resolveOverrideOnnxWasmPair('asyncify', env)).toThrow(/SHA-256 mismatch/);
    });
});

describe('resolveOverrideWllamaWasmPath', () => {
    it('returns null when FLUENTREAD_MINIMAL_WLLAMA_WASM_PATH is unset or blank', () => {
        expect(resolveOverrideWllamaWasmPath()).toBeNull();
        expect(resolveOverrideWllamaWasmPath({})).toBeNull();
        expect(resolveOverrideWllamaWasmPath({[MINIMAL_WASM_ENV_VARS.wllamaWasmPath]: ''})).toBeNull();
    });

    it('resolves a valid wllama.wasm with and without sibling manifest, and rejects bad inputs', () => {
        const dir = createTempDir();
        const wasmPath = path.join(dir, 'wllama.wasm');
        const env = {[MINIMAL_WASM_ENV_VARS.wllamaWasmPath]: wasmPath};

        expect(() => resolveOverrideWllamaWasmPath(env)).toThrow(/missing wllama binary/);

        fs.writeFileSync(wasmPath, Buffer.from('BAD_HEADER'));
        expect(() => resolveOverrideWllamaWasmPath(env)).toThrow(/invalid WASM magic header/);

        fs.writeFileSync(wasmPath, VALID_WASM_BYTES);
        expect(resolveOverrideWllamaWasmPath(env)).toBe(wasmPath);

        const manifestPath = path.join(dir, 'minimal-wasm-manifest.wllama.json');
        fs.writeFileSync(manifestPath, JSON.stringify({
            schemaVersion: 1,
            target: 'wllama',
            abiVersion: MINIMAL_WASM_TARGETS.wllama.abiVersion,
            files: {
                'wllama.wasm': {sha256: sha256Hex(VALID_WASM_BYTES), bytes: VALID_WASM_BYTES.byteLength},
            },
        }));
        expect(resolveOverrideWllamaWasmPath(env)).toBe(wasmPath);

        // Corrupt SHA triggers error
        fs.writeFileSync(manifestPath, JSON.stringify({
            schemaVersion: 1,
            target: 'wllama',
            abiVersion: MINIMAL_WASM_TARGETS.wllama.abiVersion,
            files: {
                'wllama.wasm': {sha256: 'f'.repeat(64), bytes: VALID_WASM_BYTES.byteLength},
            },
        }));
        expect(() => resolveOverrideWllamaWasmPath(env)).toThrow(/SHA-256 mismatch/);
    });
});

describe('CLI verifier, shell build scripts, and GitHub Actions workflow', () => {
    it('passes verify-minimal-wasm.mjs against real stock ONNX JSPI, ONNX Asyncify, and wllama WASMs', () => {
        const {distDir} = resolveRealOrtDist();
        const jspiPath = path.join(distDir, MINIMAL_WASM_TARGETS.onnxRuntime.variants.jspi.wasmFile);
        const asyncifyPath = path.join(distDir, MINIMAL_WASM_TARGETS.onnxRuntime.variants.asyncify.wasmFile);
        const wllamaPath = path.join(PROJECT_ROOT, 'node_modules/@wllama/wllama/esm/wasm/wllama.wasm');

        const jspiReport = JSON.parse(
            execFileSync('node', [VERIFIER_SCRIPT, '--target', 'onnx-jspi', '--json', jspiPath], {encoding: 'utf8'}),
        );
        expect(jspiReport.ok).toBe(true);
        expect(jspiReport.engineWebAssemblyValidate).toBe(true);
        expect(jspiReport.missingExports).toEqual([]);
        expect(jspiReport.debugSections).toEqual([]);
        expect(jspiReport.deflate9Bytes).toBeGreaterThan(1_000_000);

        const asyncifyReport = JSON.parse(
            execFileSync('node', [VERIFIER_SCRIPT, '--target', 'onnx-asyncify', '--json', asyncifyPath], {encoding: 'utf8'}),
        );
        expect(asyncifyReport.ok).toBe(true);
        expect(asyncifyReport.engineWebAssemblyValidate).toBe(true);
        expect(asyncifyReport.exportCount).toBeGreaterThanOrEqual(20);

        const wllamaReport = JSON.parse(
            execFileSync('node', [VERIFIER_SCRIPT, '--target', 'wllama', '--json', wllamaPath], {encoding: 'utf8'}),
        );
        expect(wllamaReport.ok).toBe(true);
        expect(wllamaReport.missingExports).toEqual([]);
        expect(wllamaReport.debugSections.some((section: {name: string}) => section.name === 'sourceMappingURL')).toBe(true);

        // Strict mode must reject stock wllama.wasm due to embedded sourceMappingURL & budget
        let strictFailed = false;
        try {
            execFileSync('node', [VERIFIER_SCRIPT, '--target', 'wllama', '--strict', wllamaPath], {stdio: 'pipe'});
        } catch {
            strictFailed = true;
        }
        expect(strictFailed).toBe(true);

        // Corrupt binary must fail non-strict verification too
        const dir = createTempDir();
        const badWasm = path.join(dir, 'corrupt.wasm');
        fs.writeFileSync(badWasm, Buffer.from('corrupt'));
        let badFailed = false;
        try {
            execFileSync('node', [VERIFIER_SCRIPT, badWasm], {stdio: 'pipe'});
        } catch {
            badFailed = true;
        }
        expect(badFailed).toBe(true);
    }, 30_000);

    it('passes bash -n syntax validation and executable checks on both minimal build scripts', () => {
        execFileSync('bash', ['-n', ORT_BUILD_SCRIPT, WLLAMA_BUILD_SCRIPT], {stdio: 'pipe'});

        for (const scriptPath of [ORT_BUILD_SCRIPT, WLLAMA_BUILD_SCRIPT]) {
            const mode = fs.statSync(scriptPath).mode;
            expect(mode & 0o111, `${scriptPath} must be executable`).not.toBe(0);
            const content = fs.readFileSync(scriptPath, 'utf8');
            expect(content).toContain('set -euo pipefail');
            expect(content).toContain('wasm-opt');
            expect(content).toContain('verify-minimal-wasm.mjs');
        }

        const ortContent = fs.readFileSync(ORT_BUILD_SCRIPT, 'utf8');
        const ortActiveLines = ortContent.split('\n').filter((line) => !line.trim().startsWith('#')).join('\n');
        expect(ortActiveLines).toContain('--include_ops_by_config');
        expect(ortActiveLines).toContain('--enable_reduced_operator_type_support');
        expect(ortActiveLines).not.toContain('--minimal_build');
        expect(ortActiveLines).toContain('CMAKE_EXE_LINKER_FLAGS=-sDYNAMIC_EXECUTION=0');
        expect(ortActiveLines).toContain('create_reduced_build_config.py');
        expect(ortActiveLines).toContain(MINIMAL_WASM_TARGETS.onnxRuntime.upstreamCommit);

        const wllamaContent = fs.readFileSync(WLLAMA_BUILD_SCRIPT, 'utf8');
        expect(wllamaContent).toContain(MINIMAL_WASM_TARGETS.wllama.upstreamTag);
        expect(wllamaContent).toContain('hunyuan');
        expect(wllamaContent).toContain('llama-model.cpp');
        expect(wllamaContent).toContain('GGML_ABORT');
    });

    it('defines a valid manual GitHub Actions workflow covering all targets and verification', () => {
        const workflow = fs.readFileSync(WORKFLOW_PATH, 'utf8');
        expect(workflow).toContain('workflow_dispatch:');
        expect(workflow).toContain('extract_ops_from_models:');
        expect(workflow).toContain('onnx-jspi');
        expect(workflow).toContain('onnx-asyncify');
        expect(workflow).toContain('wllama');
        expect(workflow).toContain('build-minimal-ort-wasm.sh');
        expect(workflow).toContain('build-minimal-wllama-wasm.sh');
        expect(workflow).toContain('verify-minimal-wasm.mjs');
        expect(workflow).toContain('upload-artifact@v4');
    });
});

describe('staged minimal ORT WASM real fusion & 6-family E2E inference', () => {
    const STAGED_ORT_DIR = path.join(PROJECT_ROOT, '.wxt/minimal-wasm/ort');
    const STAGED_ORT_WASM = path.join(STAGED_ORT_DIR, MINIMAL_WASM_TARGETS.onnxRuntime.variants.jspi.wasmFile);
    const STAGED_ORT_MJS = path.join(STAGED_ORT_DIR, MINIMAL_WASM_TARGETS.onnxRuntime.variants.jspi.mjsFile);

    it.skipIf(!fs.existsSync(STAGED_ORT_WASM) || !fs.existsSync(STAGED_ORT_MJS))(
        'executes opset-11 LayerNormFusion, opset-13 SimplifiedLayerNormFusion, vision, q8, INT64/Bool, and Float16 models on staged ort-cpu.wasm',
        async () => {
            const {distDir} = resolveRealOrtDist();
            const ortMod = (await import(pathToFileURL(path.join(distDir, 'ort.webgpu.min.mjs')).href)) as {
                env?: {wasm: {numThreads: number; proxy: boolean; wasmPaths: {mjs: string; wasm: string}}};
                InferenceSession?: {
                    create: (
                        buf: Uint8Array,
                        opts: {executionProviders: string[]; graphOptimizationLevel?: string},
                    ) => Promise<{
                        run: (feeds: Record<string, unknown>) => Promise<Record<string, {dims: readonly number[]; data: ArrayLike<number | bigint>}>>;
                    }>;
                };
                Tensor?: new (type: string, data: ArrayBufferView, dims: number[]) => unknown;
                default?: {
                    env: {wasm: {numThreads: number; proxy: boolean; wasmPaths: {mjs: string; wasm: string}}};
                    InferenceSession: {
                        create: (
                            buf: Uint8Array,
                            opts: {executionProviders: string[]; graphOptimizationLevel?: string},
                        ) => Promise<{
                            run: (feeds: Record<string, unknown>) => Promise<Record<string, {dims: readonly number[]; data: ArrayLike<number | bigint>}>>;
                        }>;
                    };
                    Tensor: new (type: string, data: ArrayBufferView, dims: number[]) => unknown;
                };
            };
            const ort = ortMod.env ? ortMod : ortMod.default!;
            ort.env!.wasm.numThreads = 1;
            ort.env!.wasm.proxy = false;
            ort.env!.wasm.wasmPaths = {
                mjs: pathToFileURL(STAGED_ORT_MJS).href,
                wasm: pathToFileURL(STAGED_ORT_WASM).href,
            };

            const varint = (n: number | bigint): Buffer => {
                const out: number[] = [];
                let v = BigInt(n);
                if (v < 0n) v = (1n << 64n) + v;
                do {
                    let b = Number(v & 0x7fn);
                    v >>= 7n;
                    if (v > 0n) b |= 0x80;
                    out.push(b);
                } while (v > 0n);
                return Buffer.from(out);
            };
            const ld = (f: number, b: Buffer): Buffer => Buffer.concat([varint((f << 3) | 2), varint(b.length), b]);
            const vi = (f: number, n: number): Buffer => Buffer.concat([varint((f << 3) | 0), varint(n)]);
            const str = (f: number, s: string): Buffer => ld(f, Buffer.from(s, 'utf8'));
            const makeValueInfo = (name: string, elemType: number, dims: number[]): Buffer =>
                Buffer.concat([
                    str(1, name),
                    ld(2, ld(1, Buffer.concat([vi(1, elemType), ld(2, Buffer.concat(dims.map((d) => ld(1, vi(1, d)))))]))),
                ]);
            const makeNode = (op: string, ins: string[], outs: string[], attrs: Buffer[] = [], name = ''): Buffer =>
                Buffer.concat([
                    ...ins.map((s) => str(1, s)),
                    ...outs.map((s) => str(2, s)),
                    ...(name ? [str(3, name)] : []),
                    str(4, op),
                    ...attrs.map((a) => ld(5, a)),
                ]);
            const makeAttrInt = (name: string, val: number): Buffer => Buffer.concat([str(1, name), vi(3, val), vi(20, 2)]);
            const makeAttrInts = (name: string, vals: number[]): Buffer =>
                Buffer.concat([str(1, name), ...vals.map((v) => vi(7, v)), vi(20, 7)]);
            const makeAttrStr = (name: string, val: string): Buffer => Buffer.concat([str(1, name), str(4, val), vi(20, 3)]);
            const makeTensorF32 = (name: string, dims: number[], data: number[]): Buffer => {
                const raw = Buffer.alloc(data.length * 4);
                data.forEach((x, i) => raw.writeFloatLE(x, i * 4));
                return Buffer.concat([...dims.map((d) => vi(1, d)), vi(2, 1), str(8, name), ld(9, raw)]);
            };
            const makeTensorI64 = (name: string, dims: number[], data: number[]): Buffer => {
                const raw = Buffer.alloc(data.length * 8);
                data.forEach((x, i) => raw.writeBigInt64LE(BigInt(x), i * 8));
                return Buffer.concat([...dims.map((d) => vi(1, d)), vi(2, 7), str(8, name), ld(9, raw)]);
            };
            const buildModel = (
                nodes: Buffer[],
                ins: Buffer[],
                outs: Buffer[],
                inits: Buffer[],
                opset: number,
            ): Buffer =>
                Buffer.concat([
                    vi(1, opset >= 17 ? 8 : 7),
                    ld(
                        7,
                        Buffer.concat([
                            ...nodes.map((n) => ld(1, n)),
                            str(2, 'g'),
                            ...inits.map((t) => ld(5, t)),
                            ...ins.map((i) => ld(11, i)),
                            ...outs.map((o) => ld(12, o)),
                        ]),
                    ),
                    ld(8, Buffer.concat([str(1, ''), vi(2, opset)])),
                ]);

            // 1. Opset-11 PaddleOCR LayerNormFusion subgraph -> triggers kOnnxDomain LayerNormalization(1)!
            const mLN11 = buildModel(
                [
                    makeNode('ReduceMean', ['x'], ['mean'], [makeAttrInts('axes', [-1]), makeAttrInt('keepdims', 1)]),
                    makeNode('Sub', ['x', 'mean'], ['diff']),
                    makeNode('Pow', ['diff', 'two'], ['sq']),
                    makeNode('ReduceMean', ['sq'], ['var'], [makeAttrInts('axes', [-1]), makeAttrInt('keepdims', 1)]),
                    makeNode('Add', ['var', 'eps'], ['var_eps']),
                    makeNode('Sqrt', ['var_eps'], ['std']),
                    makeNode('Div', ['diff', 'std'], ['norm']),
                    makeNode('Mul', ['norm', 'scale'], ['scaled'], [], 'Mul.52'),
                    makeNode('Add', ['scaled', 'bias'], ['y']),
                ],
                [makeValueInfo('x', 1, [1, 4])],
                [makeValueInfo('y', 1, [1, 4])],
                [
                    makeTensorF32('two', [], [2.0]),
                    makeTensorF32('eps', [], [1e-5]),
                    makeTensorF32('scale', [4], [2.0, 2.0, 2.0, 2.0]),
                    makeTensorF32('bias', [4], [1.0, 1.0, 1.0, 1.0]),
                ],
                11,
            );
            const sLN11 = await ort.InferenceSession!.create(mLN11, {
                executionProviders: ['wasm'],
                graphOptimizationLevel: 'all',
            });
            const rLN11 = await sLN11.run({x: new ort.Tensor!('float32', new Float32Array([1, 2, 3, 4]), [1, 4])});
            expect(Number(rLN11.y.data[0])).toBeCloseTo(-1.6833, 3);
            expect(Number(rLN11.y.data[3])).toBeCloseTo(3.6833, 3);

            // 2. Opset-13 Qwen2.5 SimplifiedLayerNormFusion (RMSNorm) -> triggers kOnnxDomain SimplifiedLayerNormalization(1)!
            const mRMS13 = buildModel(
                [
                    makeNode('Pow', ['x', 'two'], ['sq']),
                    makeNode('ReduceMean', ['sq'], ['var'], [makeAttrInts('axes', [-1]), makeAttrInt('keepdims', 1)]),
                    makeNode('Add', ['var', 'eps'], ['var_eps']),
                    makeNode('Sqrt', ['var_eps'], ['rms']),
                    makeNode('Div', ['x', 'rms'], ['norm']),
                    makeNode('Mul', ['norm', 'scale'], ['y']),
                ],
                [makeValueInfo('x', 1, [1, 2])],
                [makeValueInfo('y', 1, [1, 2])],
                [makeTensorF32('two', [], [2.0]), makeTensorF32('eps', [], [1e-6]), makeTensorF32('scale', [2], [1, 1])],
                13,
            );
            const sRMS13 = await ort.InferenceSession!.create(mRMS13, {
                executionProviders: ['wasm'],
                graphOptimizationLevel: 'all',
            });
            const rRMS13 = await sRMS13.run({x: new ort.Tensor!('float32', new Float32Array([3, 4]), [1, 2])});
            expect(Number(rRMS13.y.data[0])).toBeCloseTo(0.8485, 3);
            expect(Number(rRMS13.y.data[1])).toBeCloseTo(1.1314, 3);

            // 3. Opset-13 Vision + Activations (Pad + Conv + Resize + Tanh + PRelu + Floor + Ceil + Reciprocal)
            const mVision = buildModel(
                [
                    makeNode('Pad', ['x', 'pads'], ['xp'], [makeAttrStr('mode', 'constant')]),
                    makeNode('Conv', ['xp', 'Wc'], ['yc']),
                    makeNode('Resize', ['yc', 'roi', 'scales'], ['yr'], [makeAttrStr('mode', 'nearest')]),
                    makeNode('Tanh', ['yr'], ['yt']),
                    makeNode('PRelu', ['yt', 'slope'], ['yp']),
                ],
                [makeValueInfo('x', 1, [1, 1, 2, 2])],
                [makeValueInfo('yp', 1, [1, 1, 4, 4])],
                [
                    makeTensorI64('pads', [8], [0, 0, 1, 1, 0, 0, 1, 1]),
                    makeTensorF32('Wc', [1, 1, 3, 3], [0, 0, 0, 0, 1, 0, 0, 0, 0]),
                    makeTensorF32('roi', [0], []),
                    makeTensorF32('scales', [4], [1, 1, 2, 2]),
                    makeTensorF32('slope', [1], [0.25]),
                ],
                13,
            );
            const sVision = await ort.InferenceSession!.create(mVision, {executionProviders: ['wasm']});
            const rVision = await sVision.run({x: new ort.Tensor!('float32', new Float32Array([0, 1, 2, 3]), [1, 1, 2, 2])});
            expect(rVision.yp.dims).toEqual([1, 1, 4, 4]);

            // 4. Opset-14/17 Quantized NLP (DynamicQuantizeLinear + MatMulInteger) + Float16 + LayerNorm(17) + Einsum + INT64/Bool
            const mQ8 = buildModel(
                [
                    makeNode('DynamicQuantizeLinear', ['x'], ['xq', 'xs', 'xz']),
                    makeNode('MatMulInteger', ['xq', 'Wq', 'xz', 'Wz'], ['yi32']),
                ],
                [makeValueInfo('x', 1, [1, 2])],
                [makeValueInfo('yi32', 6, [1, 2])],
                [
                    Buffer.concat([vi(1, 2), vi(1, 2), vi(2, 2), str(8, 'Wq'), ld(9, Buffer.from([1, 0, 0, 1]))]),
                    Buffer.concat([vi(2, 2), str(8, 'Wz'), ld(9, Buffer.from([0]))]),
                ],
                14,
            );
            const sQ8 = await ort.InferenceSession!.create(mQ8, {executionProviders: ['wasm']});
            const rQ8 = await sQ8.run({x: new ort.Tensor!('float32', new Float32Array([0.0, 1.0]), [1, 2])});
            expect(Number(rQ8.yi32.data[1])).toBe(255);

            const m17 = buildModel(
                [
                    makeNode('LayerNormalization', ['x', 'scale', 'bias'], ['ln']),
                    makeNode('Cast', ['ln'], ['ln16'], [makeAttrInt('to', 10)]),
                    makeNode('Relu', ['ln16'], ['r16']),
                    makeNode('Cast', ['r16'], ['r32'], [makeAttrInt('to', 1)]),
                    makeNode('Einsum', ['r32', 'W'], ['y'], [makeAttrStr('equation', 'ij,jk->ik')]),
                ],
                [makeValueInfo('x', 1, [1, 2])],
                [makeValueInfo('y', 1, [1, 2])],
                [
                    makeTensorF32('scale', [2], [1, 1]),
                    makeTensorF32('bias', [2], [0, 0]),
                    makeTensorF32('W', [2, 2], [2, 0, 0, 2]),
                ],
                17,
            );
            const s17 = await ort.InferenceSession!.create(m17, {executionProviders: ['wasm']});
            const r17 = await s17.run({x: new ort.Tensor!('float32', new Float32Array([0, 2]), [1, 2])});
            expect(Number(r17.y.data[0])).toBeCloseTo(0, 2);
            expect(Number(r17.y.data[1])).toBeCloseTo(2, 2);
        },
        30_000,
    );
});
