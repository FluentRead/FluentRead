/**
 * @file scripts/wasm/minimal-wasm-manifest.ts
 * 文件职责：锁定 FluentRead Tier 2B 最小化 ONNX Runtime 与 wllama WASM 管线的上游版本、目标体积预算、导出契约，并提供严格校验的算子配置解析与构建期覆盖路径解析器。
 * 主要内容：声明锁定依赖版本与六类本地模型/架构清单，解析并校验 `scripts/wasm/ort-minimal-ops.config`，并在设置 `FLUENTREAD_MINIMAL_ORT_WASM_DIR` 或 `FLUENTREAD_MINIMAL_WLLAMA_WASM_PATH` 环境变量时严格核验文件存在性、WASM 魔数头与可选构建清单的 ABI/字节/SHA-256 摘要。
 * 模块边界：纯构建期与测试期校验模块，不触发实际 Emscripten/CMake 编译，不修改默认 npm 包路径，环境变量未设置时返回 `null` 保持既有打包行为不变。
 */
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {basename, dirname, resolve} from 'node:path';

export type OnnxWasmVariant = 'jspi' | 'asyncify';
export type MinimalWasmTargetId = 'onnx-jspi' | 'onnx-asyncify' | 'wllama';

export const WASM_MAGIC_HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00] as const;

export const MINIMAL_WASM_ENV_VARS = {
    ortWasmDir: 'FLUENTREAD_MINIMAL_ORT_WASM_DIR',
    wllamaWasmPath: 'FLUENTREAD_MINIMAL_WLLAMA_WASM_PATH',
} as const;

export const MINIMAL_WASM_TARGETS = {
    onnxRuntime: {
        packageName: 'onnxruntime-web',
        resolvedVia: '@huggingface/transformers-kokoro',
        lockedVersion: '1.26.0-dev.20260416-b7804b056c',
        upstreamRepo: 'https://github.com/microsoft/onnxruntime.git',
        upstreamCommit: 'b7804b056c',
        abiVersion: '1.26.0-dev.20260416-b7804b056c',
        emsdkVersion: '4.0.20',
        opsConfigPath: 'scripts/wasm/ort-minimal-ops.config',
        modelFamilies: [
            'paddle-ocr-v6',
            'lama-inpainting',
            'comic-text-detector',
            'opus-mt-q8',
            'kokoro-v1.1-tts',
            'whisper-asr',
            'sensevoice-small',
            'silero-vad',
        ] as const,
        variants: {
            jspi: {
                targetId: 'onnx-jspi' as const,
                mjsFile: 'ort-wasm-simd-threaded.jspi.mjs',
                wasmFile: 'ort-wasm-simd-threaded.jspi.wasm',
                stockBytes: 14_555_814,
                stockDeflate9Bytes: 3_516_416,
                targetMaxBytes: 6_500_000,
                targetMaxDeflate9Bytes: 2_200_000,
            },
            asyncify: {
                targetId: 'onnx-asyncify' as const,
                mjsFile: 'ort-wasm-simd-threaded.asyncify.mjs',
                wasmFile: 'ort-wasm-simd-threaded.asyncify.wasm',
                stockBytes: 23_567_050,
                stockDeflate9Bytes: 5_670_534,
                targetMaxBytes: 9_500_000,
                targetMaxDeflate9Bytes: 3_200_000,
            },
        },
    },
    wllama: {
        targetId: 'wllama' as const,
        packageName: '@wllama/wllama',
        lockedVersion: '3.6.1',
        upstreamRepo: 'https://github.com/ngxson/wllama.git',
        upstreamTag: '3.6.1',
        abiVersion: '3.6.1',
        emsdkVersion: '4.0.20',
        dawnTag: 'v20260317.182325',
        wasmFile: 'wllama.wasm',
        targetArchitectures: ['hunyuan-dense', 'hunyuan-vl', 'llama'] as const,
        targetModels: [
            'tencent/Hy-MT2-1.8B-GGUF',
            'tencent/Hy-MT3-1.8B-GGUF',
        ] as const,
        targetQuantizations: ['Q4_K_M', 'Q4_K', 'Q6_K', 'Q5_K', 'Q8_0', 'Q8_K', 'Q4_0', 'Q4_1', 'F16', 'BF16', 'F32'] as const,
        stockBytes: 8_457_512,
        stockDeflate9Bytes: 2_286_885,
        targetMaxBytes: 4_000_000,
        targetMaxDeflate9Bytes: 1_500_000,
    },
} as const;

export interface WasmExportContract {
    readonly requiredExports: readonly string[];
    readonly minExportCount: number;
    readonly minifiedExportsAllowed: boolean;
}

export const WASM_EXPORT_CONTRACTS: Readonly<Record<MinimalWasmTargetId, WasmExportContract>> = {
    'onnx-jspi': {
        requiredExports: [
            'OrtInit',
            'OrtCreateSession',
            'OrtReleaseSession',
            'OrtCreateTensor',
            'OrtRun',
            'OrtGetWebGpuDevice',
            'malloc',
            'free',
        ],
        minExportCount: 20,
        minifiedExportsAllowed: false,
    },
    'onnx-asyncify': {
        // 上游 ONNX Runtime Asyncify 变体经过 Closure/wasm-metadce 混淆，导出名为短标识符。
        requiredExports: [],
        minExportCount: 20,
        minifiedExportsAllowed: true,
    },
    wllama: {
        requiredExports: [
            'main',
            'malloc',
            'free',
            'wllama_malloc',
            'wllama_start',
            'wllama_action',
            'wllama_exit',
            'wllama_debug',
        ],
        minExportCount: 10,
        minifiedExportsAllowed: false,
    },
};

export interface OrtOpsConfigEntry {
    readonly domain: string;
    readonly opset: number;
    readonly operators: readonly string[];
    readonly lineNumber: number;
}

export interface ParsedOrtOpsConfig {
    readonly entries: readonly OrtOpsConfigEntry[];
    readonly domains: readonly string[];
    readonly operatorIndex: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface MinimalWasmArtifactRecord {
    readonly sha256: string;
    readonly bytes: number;
}

export interface MinimalWasmBuildManifest {
    readonly schemaVersion: 1;
    readonly target: MinimalWasmTargetId;
    readonly abiVersion: string;
    readonly files: Readonly<Record<string, MinimalWasmArtifactRecord>>;
}

export interface ResolvedOnnxWasmOverridePair {
    readonly mjsPath: string;
    readonly wasmPath: string;
}

const DOMAIN_PATTERN = /^[a-z0-9]+(?:\.[a-z0-9_-]+)+$/iu;
const OPERATOR_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/u;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const UNSAFE_DYNAMIC_CODE_PATTERN = /(?<![.\w$])(?:eval\s*\(|new\s+Function\b|Function\s*\()/u;

/** 校验自定义 Emscripten `.mjs` 胶水不含违反 MV3 CSP 的动态代码执行入口（`eval` / `new Function` / `Function(`）。 */
export function isCspSafeGlueSource(source: string): boolean {
    return !UNSAFE_DYNAMIC_CODE_PATTERN.test(source);
}

/** 校验字节序列是否以合法 WebAssembly v1 二进制魔数头（`\0asm\x01\0\0\0`）开头。 */
export function isValidWasmMagicHeader(bytes: Uint8Array): boolean {
    if (bytes.byteLength < WASM_MAGIC_HEADER.length) return false;
    return WASM_MAGIC_HEADER.every((expected, index) => bytes[index] === expected);
}

/**
 * 解析并严格校验 ONNX Runtime `--include_ops_by_config` 格式文件。
 * 忽略空行与 `#` 注释行；拒绝格式错误、非法域名/opset、空算子列表及重复条目。
 */
export function parseOrtOpsConfig(text: string): ParsedOrtOpsConfig {
    const entries: OrtOpsConfigEntry[] = [];
    const seenDomainOpset = new Set<string>();
    const operatorSets = new Map<string, Set<string>>();
    const lines = text.split(/\r?\n/u);

    for (let index = 0; index < lines.length; index += 1) {
        const lineNumber = index + 1;
        const trimmed = lines[index].trim();
        if (!trimmed || trimmed.startsWith('#')) continue;

        const parts = trimmed.split(';');
        if (parts.length !== 3) {
            throw new Error(`ORT ops config line ${lineNumber}: expected "<domain>;<opset>;<ops>"`);
        }

        const domain = parts[0].trim();
        const opsetText = parts[1].trim();
        const opsText = parts[2].trim();

        if (!DOMAIN_PATTERN.test(domain)) {
            throw new Error(`ORT ops config line ${lineNumber}: invalid domain "${domain}"`);
        }
        if (!/^[1-9]\d*$/u.test(opsetText)) {
            throw new Error(`ORT ops config line ${lineNumber}: invalid opset "${opsetText}"`);
        }
        const opset = Number(opsetText);
        const key = `${domain};${opset}`;
        if (seenDomainOpset.has(key)) {
            throw new Error(`ORT ops config line ${lineNumber}: duplicate domain/opset "${key}"`);
        }
        seenDomainOpset.add(key);

        if (!opsText) {
            throw new Error(`ORT ops config line ${lineNumber}: operator list must not be empty`);
        }

        const rawOperators = opsText.split(',');
        const operators: string[] = [];
        const lineSeen = new Set<string>();
        let domainSet = operatorSets.get(domain);
        if (!domainSet) {
            domainSet = new Set<string>();
            operatorSets.set(domain, domainSet);
        }

        for (const rawOp of rawOperators) {
            const operator = rawOp.trim();
            if (!OPERATOR_PATTERN.test(operator)) {
                throw new Error(`ORT ops config line ${lineNumber}: invalid operator "${operator}"`);
            }
            if (lineSeen.has(operator)) {
                throw new Error(`ORT ops config line ${lineNumber}: duplicate operator "${operator}"`);
            }
            lineSeen.add(operator);
            operators.push(operator);
            domainSet.add(operator);
        }

        entries.push({domain, opset, operators, lineNumber});
    }

    if (entries.length === 0) {
        throw new Error('ORT ops config must contain at least one operator entry');
    }

    return {
        entries,
        domains: [...operatorSets.keys()],
        operatorIndex: operatorSets,
    };
}

function assertRegularFile(filePath: string, label: string): void {
    let stats: fs.Stats;
    try {
        stats = fs.statSync(filePath);
    } catch {
        throw new Error(`Minimal WASM override missing ${label}: ${filePath}`);
    }
    if (!stats.isFile()) {
        throw new Error(`Minimal WASM override ${label} must be a regular file: ${filePath}`);
    }
}

function sha256Hex(bytes: Uint8Array): string {
    return createHash('sha256').update(bytes).digest('hex');
}

function findOptionalManifestPath(directory: string, preferredNames: readonly string[]): string | null {
    for (const fileName of preferredNames) {
        const candidate = resolve(directory, fileName);
        if (fs.existsSync(candidate)) {
            assertRegularFile(candidate, `manifest (${fileName})`);
            return candidate;
        }
    }
    return null;
}

function verifyOptionalBuildManifest(
    manifestPath: string,
    expectedTarget: MinimalWasmTargetId,
    expectedAbiVersion: string,
    expectedFiles: readonly {readonly fileName: string; readonly bytes: Uint8Array}[],
): void {
    let parsed: unknown;
    try {
        parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (error) {
        throw new Error(`Minimal WASM manifest is not valid JSON (${manifestPath}): ${String(error)}`);
    }

    if (!parsed || typeof parsed !== 'object') {
        throw new Error(`Minimal WASM manifest must be a JSON object (${manifestPath})`);
    }

    const manifest = parsed as Partial<MinimalWasmBuildManifest>;
    if (manifest.schemaVersion !== 1) {
        throw new Error(`Unsupported minimal WASM manifest schemaVersion (${manifestPath}): ${String(manifest.schemaVersion)}`);
    }
    if (manifest.target !== expectedTarget) {
        throw new Error(`Minimal WASM manifest target mismatch (${manifestPath}): expected "${expectedTarget}", got "${String(manifest.target)}"`);
    }
    if (manifest.abiVersion !== expectedAbiVersion) {
        throw new Error(`Minimal WASM manifest ABI mismatch (${manifestPath}): expected "${expectedAbiVersion}", got "${String(manifest.abiVersion)}"`);
    }
    if (!manifest.files || typeof manifest.files !== 'object') {
        throw new Error(`Minimal WASM manifest missing files map (${manifestPath})`);
    }

    for (const {fileName, bytes} of expectedFiles) {
        const record = manifest.files[fileName];
        if (!record || typeof record !== 'object') {
            throw new Error(`Minimal WASM manifest missing entry for "${fileName}" (${manifestPath})`);
        }
        if (typeof record.bytes !== 'number' || record.bytes !== bytes.byteLength) {
            throw new Error(`Minimal WASM manifest byte size mismatch for "${fileName}" (${manifestPath}): expected ${String(record.bytes)}, got ${bytes.byteLength}`);
        }
        if (typeof record.sha256 !== 'string' || !SHA256_PATTERN.test(record.sha256)) {
            throw new Error(`Minimal WASM manifest invalid sha256 for "${fileName}" (${manifestPath})`);
        }
        const actualSha256 = sha256Hex(bytes);
        if (actualSha256 !== record.sha256) {
            throw new Error(`Minimal WASM manifest SHA-256 mismatch for "${fileName}" (${manifestPath}): expected ${record.sha256}, got ${actualSha256}`);
        }
    }
}

/**
 * 解析通过 `FLUENTREAD_MINIMAL_ORT_WASM_DIR` 指定的最小化 ONNX Runtime `.mjs` + `.wasm` 资产对。
 * 环境变量未设置或为空时返回 `null`，调用方回退到默认锁定 npm 包。
 */
export function resolveOverrideOnnxWasmPair(
    variant: OnnxWasmVariant,
    env: NodeJS.ProcessEnv = process.env,
): ResolvedOnnxWasmOverridePair | null {
    const overrideDir = env[MINIMAL_WASM_ENV_VARS.ortWasmDir]?.trim();
    if (!overrideDir) return null;

    const variantConfig = MINIMAL_WASM_TARGETS.onnxRuntime.variants[variant];
    const resolvedDir = resolve(overrideDir);
    const mjsPath = resolve(resolvedDir, variantConfig.mjsFile);
    const wasmPath = resolve(resolvedDir, variantConfig.wasmFile);

    assertRegularFile(mjsPath, `ONNX ${variant} glue (.mjs)`);
    assertRegularFile(wasmPath, `ONNX ${variant} binary (.wasm)`);

    const mjsBytes = fs.readFileSync(mjsPath);
    if (mjsBytes.byteLength === 0) {
        throw new Error(`Minimal WASM override ONNX ${variant} glue is empty: ${mjsPath}`);
    }
    if (!isCspSafeGlueSource(mjsBytes.toString('utf8'))) {
        throw new Error(`Minimal WASM override ONNX ${variant} glue contains CSP-unsafe dynamic code execution (eval/Function): ${mjsPath}`);
    }
    const wasmBytes = fs.readFileSync(wasmPath);
    if (!isValidWasmMagicHeader(wasmBytes)) {
        throw new Error(`Minimal WASM override ONNX ${variant} binary has invalid WASM magic header: ${wasmPath}`);
    }

    const manifestPath = findOptionalManifestPath(resolvedDir, [
        `minimal-wasm-manifest.onnx-${variant}.json`,
        `minimal-wasm-manifest.${variant}.json`,
        'minimal-wasm-manifest.json',
    ]);
    if (manifestPath) {
        verifyOptionalBuildManifest(
            manifestPath,
            variantConfig.targetId,
            MINIMAL_WASM_TARGETS.onnxRuntime.abiVersion,
            [
                {fileName: variantConfig.mjsFile, bytes: mjsBytes},
                {fileName: variantConfig.wasmFile, bytes: wasmBytes},
            ],
        );
    }

    return {mjsPath, wasmPath};
}

/**
 * 解析通过 `FLUENTREAD_MINIMAL_WLLAMA_WASM_PATH` 指定的最小化 `wllama.wasm` 资产路径。
 * 环境变量未设置或为空时返回 `null`，调用方回退到默认锁定 npm 包。
 */
export function resolveOverrideWllamaWasmPath(
    env: NodeJS.ProcessEnv = process.env,
): string | null {
    const overridePath = env[MINIMAL_WASM_ENV_VARS.wllamaWasmPath]?.trim();
    if (!overridePath) return null;

    const wasmPath = resolve(overridePath);
    assertRegularFile(wasmPath, 'wllama binary (.wasm)');

    const wasmBytes = fs.readFileSync(wasmPath);
    if (!isValidWasmMagicHeader(wasmBytes)) {
        throw new Error(`Minimal WASM override wllama binary has invalid WASM magic header: ${wasmPath}`);
    }

    const manifestPath = findOptionalManifestPath(dirname(wasmPath), [
        'minimal-wasm-manifest.wllama.json',
        'minimal-wasm-manifest.json',
    ]);
    if (manifestPath) {
        verifyOptionalBuildManifest(
            manifestPath,
            MINIMAL_WASM_TARGETS.wllama.targetId,
            MINIMAL_WASM_TARGETS.wllama.abiVersion,
            [{fileName: basename(wasmPath), bytes: wasmBytes}],
        );
    }

    return wasmPath;
}
