#!/usr/bin/env node
/**
 * @file scripts/wasm/verify-minimal-wasm.mjs
 * 文件职责：以零外部依赖的纯 Node WebAssembly 二进制检查器与 `WebAssembly.validate()` 验证任意 ONNX/wllama `.wasm` 产物的魔数头、节结构、调试节清理状态、必需导出契约及相对锁定 npm 基线的原始/DEFLATE-9 体积变化。
 * 主要内容：解析标准 WASM 节表与导出段（同时兼容 Memory64/WasmEH 的 wllama 二进制），在 `--strict` 模式下拒绝任何 DWARF/`name`/`sourceMappingURL` 调试节与超预算体积，并输出人类可读报告或 `--json` 机器摘要。
 * 模块边界：只读校验脚本，不修改任何 WASM 或扩展产物，不执行模型推理或网络下载。
 */
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '../..');

const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
const SECTION_NAMES = {
    0: 'custom',
    1: 'type',
    2: 'import',
    3: 'function',
    4: 'table',
    5: 'memory',
    6: 'global',
    7: 'export',
    8: 'start',
    9: 'element',
    10: 'code',
    11: 'data',
    12: 'datacount',
    13: 'tag',
};
const EXPORT_KINDS = {
    0: 'function',
    1: 'table',
    2: 'memory',
    3: 'global',
    4: 'tag',
};

const TARGET_CONTRACTS = {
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
        targetMaxBytes: 6_500_000,
    },
    'onnx-asyncify': {
        requiredExports: [],
        minExportCount: 20,
        targetMaxBytes: 9_500_000,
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
        targetMaxBytes: 4_000_000,
    },
};

function isDebugCustomSection(name) {
    return name === 'sourceMappingURL'
        || name === 'external_debug_info'
        || name === 'name'
        || name.startsWith('.debug')
        || name.startsWith('reloc.');
}

function readVarUint32(buffer, offset, end) {
    let value = 0;
    let shift = 0;
    let pos = offset;
    let count = 0;
    while (pos < end) {
        const byte = buffer[pos++];
        count += 1;
        if (count === 5 && (byte & 0xf0) !== 0) {
            throw new Error(`Overflowing LEB128 uint32 at offset ${offset}`);
        }
        value = (value + (byte & 0x7f) * (2 ** shift)) >>> 0;
        if ((byte & 0x80) === 0) return {value, offset: pos};
        shift += 7;
    }
    throw new Error(`Unexpected EOF while reading LEB128 integer at offset ${offset}`);
}

function parseWasmBinary(buffer) {
    if (buffer.byteLength < WASM_MAGIC.length) {
        throw new Error(`File too small (${buffer.byteLength} bytes) to be a valid WebAssembly module`);
    }
    for (let index = 0; index < WASM_MAGIC.length; index += 1) {
        if (buffer[index] !== WASM_MAGIC[index]) {
            throw new Error(`Invalid WebAssembly magic/version header at byte ${index}`);
        }
    }

    const sections = [];
    const customSections = [];
    const exports = [];
    let usesPostMvpProposals = false;
    let offset = 8;

    while (offset < buffer.byteLength) {
        const id = buffer[offset++];
        if (!(id in SECTION_NAMES)) {
            throw new Error(`Unknown WebAssembly section id ${id} at offset ${offset - 1}`);
        }
        const sizeRead = readVarUint32(buffer, offset, buffer.byteLength);
        const start = sizeRead.offset;
        const end = start + sizeRead.value;
        if (end > buffer.byteLength) {
            throw new Error(`Truncated WebAssembly section ${SECTION_NAMES[id]} (ends at ${end} > ${buffer.byteLength})`);
        }

        sections.push({id, name: SECTION_NAMES[id], size: sizeRead.value});

        if (id === 13) {
            usesPostMvpProposals = true;
        } else if (id === 4 && sizeRead.value >= 3) {
            // Table limits flags >= 0x04 indicate table64/memory64 proposal flags.
            const countRead = readVarUint32(buffer, start, end);
            if (countRead.value > 0 && countRead.offset + 1 < end) {
                const flags = buffer[countRead.offset + 1];
                if ((flags & 0x04) !== 0) usesPostMvpProposals = true;
            }
        } else if (id === 5 && sizeRead.value >= 2) {
            const countRead = readVarUint32(buffer, start, end);
            if (countRead.value > 0 && countRead.offset < end) {
                const flags = buffer[countRead.offset];
                if ((flags & 0x04) !== 0) usesPostMvpProposals = true;
            }
        } else if (id === 0) {
            const nameLen = readVarUint32(buffer, start, end);
            const nameEnd = nameLen.offset + nameLen.value;
            if (nameEnd > end) {
                throw new Error(`Truncated custom section name at offset ${start}`);
            }
            const name = buffer.subarray(nameLen.offset, nameEnd).toString('utf8');
            customSections.push({name, size: sizeRead.value, isDebug: isDebugCustomSection(name)});
        } else if (id === 7) {
            const countRead = readVarUint32(buffer, start, end);
            let pos = countRead.offset;
            for (let index = 0; index < countRead.value; index += 1) {
                const nameLen = readVarUint32(buffer, pos, end);
                const nameEnd = nameLen.offset + nameLen.value;
                if (nameEnd >= end) {
                    throw new Error(`Truncated export entry #${index}`);
                }
                const name = buffer.subarray(nameLen.offset, nameEnd).toString('utf8');
                const kindByte = buffer[nameEnd];
                const indexRead = readVarUint32(buffer, nameEnd + 1, end);
                exports.push({
                    name,
                    kind: EXPORT_KINDS[kindByte] ?? `unknown(${kindByte})`,
                });
                pos = indexRead.offset;
            }
        }

        offset = end;
    }

    return {
        sections,
        customSections,
        exports,
        usesPostMvpProposals,
    };
}

function inferTarget(filePath) {
    const base = path.basename(filePath).toLowerCase();
    if (base.includes('jspi')) return 'onnx-jspi';
    if (base.includes('asyncify')) return 'onnx-asyncify';
    if (base.includes('wllama')) return 'wllama';
    return null;
}

function resolveStockWasmPath(target) {
    if (!target) return null;
    try {
        const rootRequire = createRequire(path.join(PROJECT_ROOT, 'package.json'));
        if (target === 'wllama') {
            return path.join(PROJECT_ROOT, 'node_modules/@wllama/wllama/esm/wasm/wllama.wasm');
        }
        const transformersRequire = createRequire(rootRequire.resolve('@huggingface/transformers-kokoro'));
        const ortDist = path.dirname(transformersRequire.resolve('onnxruntime-web/webgpu'));
        const fileName = target === 'onnx-jspi'
            ? 'ort-wasm-simd-threaded.jspi.wasm'
            : 'ort-wasm-simd-threaded.asyncify.wasm';
        return path.join(ortDist, fileName);
    } catch {
        return null;
    }
}

function formatMiB(bytes) {
    return `${(bytes / 1_000_000).toFixed(2)} MB`;
}

function parseCliArgs(argv) {
    let target = 'auto';
    let strict = false;
    let json = false;
    let stockPath = null;
    let wasmPath = null;

    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === '--strict') {
            strict = true;
        } else if (arg === '--json') {
            json = true;
        } else if (arg === '--target') {
            target = argv[++index] ?? '';
        } else if (arg === '--stock') {
            stockPath = argv[++index] ?? '';
        } else if (arg === '--help' || arg === '-h') {
            console.log(
                'Usage: node scripts/wasm/verify-minimal-wasm.mjs [--target onnx-jspi|onnx-asyncify|wllama|auto] [--stock <path>] [--strict] [--json] <wasm-path>',
            );
            process.exit(0);
        } else if (arg.startsWith('-')) {
            throw new Error(`Unknown option: ${arg}`);
        } else if (!wasmPath) {
            wasmPath = arg;
        } else {
            throw new Error(`Unexpected extra positional argument: ${arg}`);
        }
    }

    if (!wasmPath) {
        throw new Error('Missing required <wasm-path> argument');
    }
    if (target !== 'auto' && !(target in TARGET_CONTRACTS)) {
        throw new Error(`Unsupported --target "${target}". Expected onnx-jspi, onnx-asyncify, wllama, or auto`);
    }

    return {target, strict, json, stockPath, wasmPath};
}

function verifyWasmFile({wasmPath, target, strict, stockPath}) {
    const resolvedPath = path.resolve(wasmPath);
    if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
        throw new Error(`WASM file does not exist: ${resolvedPath}`);
    }

    const resolvedTarget = target === 'auto' ? inferTarget(resolvedPath) : target;
    const buffer = fs.readFileSync(resolvedPath);
    const parsed = parseWasmBinary(buffer);
    const engineValidate = WebAssembly.validate(buffer);
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    const deflate9Bytes = zlib.deflateRawSync(buffer, {level: 9}).byteLength;

    const debugSections = parsed.customSections.filter((section) => section.isDebug);
    const exportNames = new Set(parsed.exports.map((entry) => entry.name));
    const errors = [];
    const warnings = [];

    if (!engineValidate) {
        if (parsed.usesPostMvpProposals) {
            warnings.push(
                'WebAssembly.validate() returned false on current Node runtime because module uses Memory64/WasmEH proposals; pure binary section validation passed.',
            );
        } else {
            errors.push('WebAssembly.validate() failed for standard WASM module');
        }
    }

    const contract = resolvedTarget ? TARGET_CONTRACTS[resolvedTarget] : null;
    const missingExports = [];
    if (contract) {
        if (parsed.exports.length < contract.minExportCount) {
            errors.push(
                `Export count ${parsed.exports.length} is below minimum required ${contract.minExportCount} for ${resolvedTarget}`,
            );
        }
        for (const required of contract.requiredExports) {
            if (!exportNames.has(required)) missingExports.push(required);
        }
        if (missingExports.length > 0) {
            errors.push(`Missing required ${resolvedTarget} exports: ${missingExports.join(', ')}`);
        }
    }

    if (debugSections.length > 0) {
        const names = debugSections.map((section) => `${section.name}(${section.size}B)`).join(', ');
        if (strict) {
            errors.push(`Strict mode rejected debug custom sections: ${names}`);
        } else {
            warnings.push(`Debug custom sections present (strip with wasm-opt --strip-debug): ${names}`);
        }
    }

    if (strict && contract && buffer.byteLength > contract.targetMaxBytes) {
        errors.push(
            `Strict mode size budget exceeded for ${resolvedTarget}: ${buffer.byteLength} bytes > ${contract.targetMaxBytes} bytes`,
        );
    }

    const resolvedStockPath = stockPath ? path.resolve(stockPath) : resolveStockWasmPath(resolvedTarget);
    let stockComparison = null;
    if (resolvedStockPath && fs.existsSync(resolvedStockPath) && fs.statSync(resolvedStockPath).isFile()) {
        const sameFile = resolvedStockPath === resolvedPath;
        const stockRawBytes = sameFile ? buffer.byteLength : fs.statSync(resolvedStockPath).size;
        const stockDeflate9Bytes = sameFile
            ? deflate9Bytes
            : zlib.deflateRawSync(fs.readFileSync(resolvedStockPath), {level: 9}).byteLength;
        const rawDeltaBytes = buffer.byteLength - stockRawBytes;
        const deflate9DeltaBytes = deflate9Bytes - stockDeflate9Bytes;
        stockComparison = {
            stockPath: resolvedStockPath,
            stockRawBytes,
            stockDeflate9Bytes,
            rawDeltaBytes,
            rawDeltaPercent: Number(((rawDeltaBytes / stockRawBytes) * 100).toFixed(2)),
            deflate9DeltaBytes,
            deflate9DeltaPercent: Number(((deflate9DeltaBytes / stockDeflate9Bytes) * 100).toFixed(2)),
        };
    }

    return {
        ok: errors.length === 0,
        file: resolvedPath,
        target: resolvedTarget,
        strict,
        sha256,
        rawBytes: buffer.byteLength,
        deflate9Bytes,
        engineWebAssemblyValidate: engineValidate,
        usesPostMvpProposals: parsed.usesPostMvpProposals,
        sectionCount: parsed.sections.length,
        exportCount: parsed.exports.length,
        missingExports,
        customSections: parsed.customSections,
        debugSections,
        stockComparison,
        warnings,
        errors,
    };
}

function printHumanReport(report) {
    console.log(`WASM Verification: ${report.ok ? 'PASS' : 'FAIL'}`);
    console.log(`  File:       ${report.file}`);
    console.log(`  Target:     ${report.target ?? 'unknown'} (strict=${report.strict})`);
    console.log(`  SHA-256:    ${report.sha256}`);
    console.log(`  Raw size:   ${report.rawBytes.toLocaleString('en-US')} bytes (${formatMiB(report.rawBytes)})`);
    console.log(`  DEFLATE-9:  ${report.deflate9Bytes.toLocaleString('en-US')} bytes (${formatMiB(report.deflate9Bytes)})`);
    console.log(`  Exports:    ${report.exportCount} (missing=${report.missingExports.length})`);
    console.log(`  Debug secs: ${report.debugSections.length === 0 ? 'none' : report.debugSections.map((s) => `${s.name}(${s.size}B)`).join(', ')}`);
    console.log(`  Engine val: ${report.engineWebAssemblyValidate}${report.usesPostMvpProposals ? ' (post-MVP proposals detected)' : ''}`);
    if (report.stockComparison) {
        const cmp = report.stockComparison;
        console.log(`  vs Stock:   raw ${cmp.rawDeltaBytes >= 0 ? '+' : ''}${cmp.rawDeltaBytes.toLocaleString('en-US')} B (${cmp.rawDeltaPercent}%), DEFLATE-9 ${cmp.deflate9DeltaBytes >= 0 ? '+' : ''}${cmp.deflate9DeltaBytes.toLocaleString('en-US')} B (${cmp.deflate9DeltaPercent}%)`);
    }
    for (const warning of report.warnings) console.log(`  WARNING:    ${warning}`);
    for (const error of report.errors) console.error(`  ERROR:      ${error}`);
}

try {
    const options = parseCliArgs(process.argv.slice(2));
    const report = verifyWasmFile(options);
    if (options.json) {
        console.log(JSON.stringify(report, null, 2));
    } else {
        printHumanReport(report);
    }
    process.exit(report.ok ? 0 : 1);
} catch (error) {
    console.error(`[verify-minimal-wasm] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
}
