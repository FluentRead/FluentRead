/**
 * @file tests/wasmSectionStrip.test.ts
 * 文件职责：验证 `scripts/wasm/wasm-section-strip.ts` 的 WebAssembly 二进制严格解析、无损自定义段剥离、校验边界与 SHA-256 文件缓存行为。
 * 主要内容：
 * - 验证损坏魔数、非 v1 版本、截断 LEB128、溢出 uint32 LEB128、非规范补零 LEB128、截断段体、截断自定义段名、非法 UTF-8、损坏导出段等异常输入快速失败；
 * - 验证合成二进制中多自定义段（`sourceMappingURL`/`name`/`producers`/`linking`/`.debug_*` 与保留段 `target_features`）、自定义剥离集合以及 `tag`(id=13) 和未知语义段逐字节原样保留；
 * - 在真实 `node_modules/@wllama/wllama/esm/wasm/wllama.wasm` 上验证 `sourceMappingURL` 剥离、`WebAssembly.validate(stripped) === true`、语义段与导出函数逐字节不变及 `prepareStrippedWasmFile` 缓存命中。
 * 模块边界：仅操作内存二进制与临时测试目录，不修改 `node_modules` 或工作区构建缓存。
 */
import fs from 'node:fs';
import os from 'node:os';
import {resolve} from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    DEFAULT_STRIPPABLE_CUSTOM_SECTIONS,
    inspectWasmBinary,
    prepareStrippedWasmFile,
    stripWasmCustomSections,
} from '../scripts/wasm/wasm-section-strip';

const PROJECT_ROOT = resolve(__dirname, '..');
const WLLAMA_WASM_PATH = resolve(PROJECT_ROOT, 'node_modules/@wllama/wllama/esm/wasm/wllama.wasm');
const WASM_HEADER = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

const tempDirs: string[] = [];

function makeTempDir(): string {
    const dir = fs.mkdtempSync(resolve(os.tmpdir(), 'fr-wasm-strip-'));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        fs.rmSync(tempDirs.pop()!, {recursive: true, force: true});
    }
});

function encodeLeb128(value: number): number[] {
    const out: number[] = [];
    let v = value >>> 0;
    do {
        let byte = v & 0x7f;
        v >>>= 7;
        if (v !== 0) byte |= 0x80;
        out.push(byte);
    } while (v !== 0);
    return out;
}

function makeSection(id: number, payload: readonly number[]): Uint8Array {
    return new Uint8Array([id, ...encodeLeb128(payload.length), ...payload]);
}

function makeCustomSection(name: string, body: readonly number[] = [0xde, 0xad]): Uint8Array {
    const nameBytes = Array.from(new TextEncoder().encode(name));
    return makeSection(0, [...encodeLeb128(nameBytes.length), ...nameBytes, ...body]);
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
    const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return out;
}

/** 构造一个合法且可通过 WebAssembly.validate 的最小 WASM 模块（含 type/function/memory/tag/export/code）。 */
function makeValidMinimalWasm(extraSections: Uint8Array[] = []): Uint8Array<ArrayBuffer> {
    // type section: 1 func type () -> ()
    const typeSec = makeSection(1, [0x01, 0x60, 0x00, 0x00]);
    // function section: 1 func of type 0
    const funcSec = makeSection(3, [0x01, 0x00]);
    // memory section: 1 memory, min=1
    const memSec = makeSection(5, [0x01, 0x00, 0x01]);
    // tag section (id=13): 1 exception tag of type 0
    const tagSec = makeSection(13, [0x01, 0x00, 0x00]);
    // export section: "noop" (func 0) + "memory" (mem 0)
    const noopName = Array.from(new TextEncoder().encode('noop'));
    const memName = Array.from(new TextEncoder().encode('memory'));
    const exportSec = makeSection(7, [
        0x02,
        noopName.length, ...noopName, 0x00, 0x00,
        memName.length, ...memName, 0x02, 0x00,
    ]);
    // code section: 1 body [size=2, 0 locals, end(0x0b)]
    const codeSec = makeSection(10, [0x01, 0x02, 0x00, 0x0b]);

    return concatBytes(WASM_HEADER, typeSec, funcSec, memSec, tagSec, exportSec, codeSec, ...extraSections);
}

describe('wasm custom-section stripper', () => {
    it('严格校验 WASM 头、LEB128 编码、段截断、UTF-8 自定义段名与导出段格式', () => {
        // Too short
        expect(() => inspectWasmBinary(new Uint8Array([0x00, 0x61, 0x73]))).toThrow(/expected at least 8 header bytes/u);
        // Bad magic
        expect(() => inspectWasmBinary(new Uint8Array([0x00, 0x42, 0x41, 0x44, 0x01, 0x00, 0x00, 0x00]))).toThrow(/bad magic header/u);
        // Bad version
        expect(() => inspectWasmBinary(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x02, 0x00, 0x00, 0x00]))).toThrow(/Unsupported WebAssembly binary version/u);

        // Truncated LEB128 (EOF right after section id, and EOF mid-LEB128)
        expect(() => inspectWasmBinary(concatBytes(WASM_HEADER, new Uint8Array([1])))).toThrow(/Truncated LEB128/u);
        expect(() => inspectWasmBinary(concatBytes(WASM_HEADER, new Uint8Array([1, 0x80])))).toThrow(/Truncated LEB128/u);

        // Overflowing uint32 LEB128 (5th byte >= 0x10 or >5 bytes)
        expect(() => inspectWasmBinary(concatBytes(WASM_HEADER, new Uint8Array([1, 0x80, 0x80, 0x80, 0x80, 0x10])))).toThrow(/Overflowing LEB128 uint32/u);
        expect(() => inspectWasmBinary(concatBytes(WASM_HEADER, new Uint8Array([1, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00])))).toThrow(/Overflowing LEB128 uint32/u);

        // Spec-valid 5-byte padded LEB128 (WebAssembly §5.2.2, emitted by LLVM wasm-ld) is accepted
        const paddedTypeSec = new Uint8Array([1, 0x84, 0x80, 0x80, 0x80, 0x00, 0x01, 0x60, 0x00, 0x00]);
        const paddedWasm = concatBytes(WASM_HEADER, paddedTypeSec);
        expect(WebAssembly.validate(paddedWasm)).toBe(true);
        expect(inspectWasmBinary(paddedWasm).sections[0]?.payloadBytes).toBe(4);

        // Truncated section payload
        expect(() => inspectWasmBinary(concatBytes(WASM_HEADER, new Uint8Array([1, 0x05, 0x01, 0x02])))).toThrow(/Truncated WebAssembly section/u);

        // Truncated custom section name
        expect(() => inspectWasmBinary(concatBytes(WASM_HEADER, makeSection(0, [0x05, 0x61, 0x62])))).toThrow(/Truncated custom section name/u);

        // Invalid UTF-8 in custom section name
        expect(() => inspectWasmBinary(concatBytes(WASM_HEADER, makeSection(0, [0x02, 0xff, 0xfe])))).toThrow(/Invalid UTF-8 string/u);

        // Truncated export entry (missing kind byte after name)
        expect(() => inspectWasmBinary(concatBytes(WASM_HEADER, makeSection(7, [0x01, 0x01, 0x61])))).toThrow(/Truncated export entry/u);

        // Unexpected trailing bytes inside export section
        expect(() => inspectWasmBinary(concatBytes(WASM_HEADER, makeSection(7, [0x00, 0x99])))).toThrow(/Unexpected trailing bytes in export section/u);
    });

    it('剥离允许的非语义自定义段并逐字节保留语义段、tag(id=13)、未知语义段与非白名单自定义段', () => {
        const strippedCustom = [
            makeCustomSection('sourceMappingURL', [0x61, 0x2e, 0x6d, 0x61, 0x70]),
            makeCustomSection('external_debug_info', [0x64]),
            makeCustomSection('name', [0x01, 0x02, 0x03]),
            makeCustomSection('producers', [0x00]),
            makeCustomSection('linking', [0x02]),
            makeCustomSection('.debug_info', [0xaa, 0xbb, 0xcc]),
            makeCustomSection('.debug_line', [0xdd, 0xee]),
            makeCustomSection('reloc.CODE', [0x01, 0x02]),
        ];
        const keptCustom = makeCustomSection('target_features', [0x01, 0x2b, 0x04, 0x73, 0x69, 0x6d, 0x64]);
        const validWithCustoms = makeValidMinimalWasm([...strippedCustom, keptCustom]);
        expect(WebAssembly.validate(validWithCustoms)).toBe(true);

        // Multi-byte LEB128 (> 127 bytes payload) exercised cleanly
        const largeDebug = makeCustomSection('.debug_str', new Array(200).fill(0x41));
        const withLargeDebug = concatBytes(validWithCustoms, largeDebug);

        const before = inspectWasmBinary(withLargeDebug);
        expect(before.totalBytes).toBe(withLargeDebug.byteLength);
        expect(before.exportedFunctions).toEqual(['noop']);
        expect(before.customSections).toEqual([
            'sourceMappingURL',
            'external_debug_info',
            'name',
            'producers',
            'linking',
            '.debug_info',
            '.debug_line',
            'reloc.CODE',
            'target_features',
            '.debug_str',
        ]);
        expect(before.sections.some((s) => s.id === 13 && s.kind === 'tag')).toBe(true);

        const stripped = stripWasmCustomSections(withLargeDebug);
        expect(WebAssembly.validate(stripped)).toBe(true);

        const after = inspectWasmBinary(stripped);
        expect(after.customSections).toEqual(['target_features']);
        expect(after.exportedFunctions).toEqual(['noop']);
        expect(after.sections.some((s) => s.id === 13 && s.kind === 'tag')).toBe(true);
        expect(stripped.byteLength).toBe(makeValidMinimalWasm([keptCustom]).byteLength);
        expect(Buffer.from(stripped).equals(Buffer.from(makeValidMinimalWasm([keptCustom])))).toBe(true);

        // Explicit narrow strip set: only strip sourceMappingURL, keep .debug_info & name
        const narrow = stripWasmCustomSections(withLargeDebug, new Set(['sourceMappingURL']));
        const narrowInfo = inspectWasmBinary(narrow);
        expect(narrowInfo.customSections).toEqual([
            'external_debug_info',
            'name',
            'producers',
            'linking',
            '.debug_info',
            '.debug_line',
            'reloc.CODE',
            'target_features',
            '.debug_str',
        ]);

        // Unknown future semantic section id (e.g. id=20) is inspected as unknown(20) and preserved byte-for-byte
        const unknownSemantic = makeSection(20, [0x01, 0x02, 0x03]);
        const withUnknown = concatBytes(WASM_HEADER, unknownSemantic, makeCustomSection('name', [0x01]));
        const unknownInfo = inspectWasmBinary(withUnknown);
        expect(unknownInfo.sections[0]?.kind).toBe('unknown(20)');
        const strippedUnknown = stripWasmCustomSections(withUnknown);
        expect(Buffer.from(strippedUnknown).equals(Buffer.from(concatBytes(WASM_HEADER, unknownSemantic)))).toBe(true);
    });

    it('支持 prepareStrippedWasmFile 缓存复用、非法文件名拒绝与无效 WASM 拒绝', () => {
        const root = makeTempDir();
        const src = resolve(root, 'valid.wasm');
        const original = makeValidMinimalWasm([makeCustomSection('sourceMappingURL', [0x78, 0x79])]);
        fs.writeFileSync(src, original);

        expect(() => prepareStrippedWasmFile(root, src, '')).toThrow(/Invalid stripped WASM cache filename/u);
        expect(() => prepareStrippedWasmFile(root, src, '../escape.wasm')).toThrow(/Invalid stripped WASM cache filename/u);
        expect(() => prepareStrippedWasmFile(root, src, 'bad.bin')).toThrow(/Invalid stripped WASM cache filename/u);

        const cachedPath1 = prepareStrippedWasmFile(root, src, 'valid.wasm');
        expect(cachedPath1).toContain('.wxt');
        expect(fs.existsSync(cachedPath1)).toBe(true);
        const cachedBytes = fs.readFileSync(cachedPath1);
        expect(WebAssembly.validate(cachedBytes)).toBe(true);
        expect(cachedBytes.byteLength).toBeLessThan(original.byteLength);

        // Within the 1s racy-clean window, sidecar is bypassed and source is still hashed
        const racySpy = vi.spyOn(fs, 'readFileSync');
        try {
            expect(prepareStrippedWasmFile(root, src, 'valid.wasm', DEFAULT_STRIPPABLE_CUSTOM_SECTIONS)).toBe(cachedPath1);
            expect(racySpy.mock.calls.some(([target]) => String(target) === src)).toBe(true);
        } finally {
            racySpy.mockRestore();
        }

        // Past the 1s racy-clean window, second call hits sidecar fast-path without re-reading the .wasm binary
        const statBefore = fs.statSync(cachedPath1).mtimeMs;
        const futureNow = Date.now() + 2_000;
        const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(futureNow);
        const readFileSyncSpy = vi.spyOn(fs, 'readFileSync');
        let cachedPath2: string;
        try {
            cachedPath2 = prepareStrippedWasmFile(root, src, 'valid.wasm', DEFAULT_STRIPPABLE_CUSTOM_SECTIONS);
            expect(readFileSyncSpy.mock.calls.some(([target]) => String(target) === src)).toBe(false);
        } finally {
            readFileSyncSpy.mockRestore();
            nowSpy.mockRestore();
        }
        expect(cachedPath2).toBe(cachedPath1);
        expect(fs.statSync(cachedPath2).mtimeMs).toBe(statBefore);

        // Sidecar includes codeHash and mismatches invalidate cleanly
        const cacheDir = resolve(root, '.wxt/wasm-stripped');
        const sidecarFile = fs.readdirSync(cacheDir).find((name) => name.endsWith('-valid.wasm.meta.json'))!;
        const sidecarPath = resolve(cacheDir, sidecarFile);
        const validSidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8')) as Record<string, string>;
        expect(validSidecar.codeHash).toMatch(/^[0-9a-f]{16}$/u);
        fs.writeFileSync(sidecarPath, JSON.stringify({...validSidecar, codeHash: '0'.repeat(16)}));
        const staleHashNowSpy = vi.spyOn(Date, 'now').mockReturnValue(futureNow);
        const staleHashReadSpy = vi.spyOn(fs, 'readFileSync');
        try {
            expect(prepareStrippedWasmFile(root, src, 'valid.wasm')).toBe(cachedPath1);
            expect(staleHashReadSpy.mock.calls.some(([target]) => String(target) === src)).toBe(true);
        } finally {
            staleHashReadSpy.mockRestore();
            staleHashNowSpy.mockRestore();
        }
        expect((JSON.parse(fs.readFileSync(sidecarPath, 'utf8')) as {codeHash: string}).codeHash).toBe(validSidecar.codeHash);

        // Corrupt sidecar JSON, non-ENOENT sidecar read error, missing sidecar ENOENT, and outputPath stat errors (all past racy-clean window)
        const sidecarErrorNowSpy = vi.spyOn(Date, 'now').mockReturnValue(futureNow);
        try {
            // Corrupt sidecar JSON falls back cleanly to SHA-256 and refreshes sidecar
            fs.writeFileSync(sidecarPath, '{not-json');
            expect(prepareStrippedWasmFile(root, src, 'valid.wasm')).toBe(cachedPath1);
            expect(() => JSON.parse(fs.readFileSync(sidecarPath, 'utf8'))).not.toThrow();

            // Path traversal outputFile in sidecar is ignored and rewritten safely
            const tampered = JSON.parse(fs.readFileSync(sidecarPath, 'utf8')) as Record<string, string>;
            fs.writeFileSync(sidecarPath, JSON.stringify({...tampered, outputFile: '../escape-valid.wasm'}));
            expect(prepareStrippedWasmFile(root, src, 'valid.wasm')).toBe(cachedPath1);
            expect((JSON.parse(fs.readFileSync(sidecarPath, 'utf8')) as {outputFile: string}).outputFile).not.toContain('..');

            // Non-ENOENT error reading sidecar is rethrown
            const readErrSpy = vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
                throw Object.assign(new Error('permission denied'), {code: 'EACCES'});
            });
            try {
                expect(() => prepareStrippedWasmFile(root, src, 'valid.wasm')).toThrow(/permission denied/u);
            } finally {
                readErrSpy.mockRestore();
            }

            // Missing sidecar (ENOENT) past racy-clean window falls back and recreates sidecar
            fs.rmSync(sidecarPath);
            expect(prepareStrippedWasmFile(root, src, 'valid.wasm')).toBe(cachedPath1);
            expect(fs.existsSync(sidecarPath)).toBe(true);

            // Missing cached output file (ENOENT) triggers regeneration despite intact sidecar
            fs.rmSync(cachedPath1);
            expect(prepareStrippedWasmFile(root, src, 'valid.wasm')).toBe(cachedPath1);
            expect(fs.existsSync(cachedPath1)).toBe(true);

            // Non-ENOENT error stating outputPath is rethrown
            const origStatSync = fs.statSync;
            const statErrSpy = vi.spyOn(fs, 'statSync').mockImplementation(((target, options) => {
                if (String(target) === cachedPath1) {
                    throw Object.assign(new Error('stat denied'), {code: 'EACCES'});
                }
                return origStatSync(target as fs.PathLike, options as never);
            }) as typeof fs.statSync);
            try {
                expect(() => prepareStrippedWasmFile(root, src, 'valid.wasm')).toThrow(/stat denied/u);
            } finally {
                statErrSpy.mockRestore();
            }

            // Non-file outputPath is rejected by sidecar isFile() check and falls back to SHA-256 path
            fs.rmSync(cachedPath1);
            fs.mkdirSync(cachedPath1);
            const dirFallbackReadSpy = vi.spyOn(fs, 'readFileSync');
            try {
                expect(prepareStrippedWasmFile(root, src, 'valid.wasm')).toBe(cachedPath1);
                expect(dirFallbackReadSpy.mock.calls.some(([target]) => String(target) === src)).toBe(true);
            } finally {
                dirFallbackReadSpy.mockRestore();
                fs.rmSync(cachedPath1, {recursive: true, force: true});
            }
            expect(prepareStrippedWasmFile(root, src, 'valid.wasm')).toBe(cachedPath1);
        } finally {
            sidecarErrorNowSpy.mockRestore();
        }

        // Replacing source file invalidates sidecar and produces new stripped cache entry
        const updated = makeValidMinimalWasm([makeCustomSection('sourceMappingURL', [0x01, 0x02, 0x03, 0x04])]);
        fs.writeFileSync(src, updated);
        const cachedPath3 = prepareStrippedWasmFile(root, src, 'valid.wasm');
        expect(cachedPath3).not.toBe(cachedPath1);
        expect(WebAssembly.validate(fs.readFileSync(cachedPath3))).toBe(true);

        // Atomic write cleans up temporary file when rename fails
        const failSrc = resolve(root, 'rename-fail.wasm');
        fs.writeFileSync(failSrc, makeValidMinimalWasm([makeCustomSection('sourceMappingURL', [0xaa])]));
        const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
            throw new Error('simulated rename failure');
        });
        try {
            expect(() => prepareStrippedWasmFile(root, failSrc, 'rename-fail.wasm')).toThrow(/simulated rename failure/u);
        } finally {
            renameSpy.mockRestore();
        }
        expect(fs.readdirSync(cacheDir).filter((name) => name.endsWith('.tmp'))).toEqual([]);

        // If a validator unexpectedly rejects stripped output for a previously-valid binary, fail loudly
        const validateSpy = vi.spyOn(WebAssembly, 'validate')
            .mockReturnValueOnce(true)
            .mockReturnValueOnce(false);
        const badResultPath = resolve(root, 'regression.wasm');
        fs.writeFileSync(badResultPath, original);
        try {
            expect(() => prepareStrippedWasmFile(root, badResultPath, 'regression.wasm')).toThrow(/failed WebAssembly\.validate/u);
        } finally {
            validateSpy.mockRestore();
        }
    });

    it('在真实 wllama.wasm 与 pdfjs WASM 上无损剥离非语义自定义段并保持语义段逐字节一致', () => {
        const raw = fs.readFileSync(WLLAMA_WASM_PATH);
        const before = inspectWasmBinary(raw);
        expect(before.customSections).toContain('sourceMappingURL');
        expect(before.sections.some((s) => s.id === 13 && s.kind === 'tag')).toBe(true);
        expect(before.exportedFunctions.length).toBeGreaterThan(0);

        const stripped = stripWasmCustomSections(raw);
        // Preserve WebAssembly.validate parity with the original binary under the host runtime
        expect(WebAssembly.validate(stripped)).toBe(WebAssembly.validate(raw));
        expect(stripped.byteLength).toBeLessThan(raw.byteLength);

        const after = inspectWasmBinary(stripped);
        expect(after.customSections).not.toContain('sourceMappingURL');
        expect(after.exportedFunctions).toEqual(before.exportedFunctions);

        // Every non-custom semantic section must match byte-for-byte
        const semanticBefore = before.sections.filter((s) => s.id !== 0);
        const semanticAfter = after.sections.filter((s) => s.id !== 0);
        expect(semanticAfter.length).toBe(semanticBefore.length);
        for (let i = 0; i < semanticBefore.length; i += 1) {
            const a = semanticBefore[i]!;
            const b = semanticAfter[i]!;
            expect(b.id).toBe(a.id);
            expect(b.totalBytes).toBe(a.totalBytes);
            expect(
                Buffer.from(raw.subarray(a.offset, a.offset + a.totalBytes))
                    .equals(Buffer.from(stripped.subarray(b.offset, b.offset + b.totalBytes))),
            ).toBe(true);
        }

        // End-to-end prepareStrippedWasmFile on real wllama.wasm
        const root = makeTempDir();
        const outPath = prepareStrippedWasmFile(root, WLLAMA_WASM_PATH, 'wllama.wasm');
        expect(fs.readFileSync(outPath).equals(Buffer.from(stripped))).toBe(true);

        // Also verify real Node-validatable WASM (pdfjs-dist openjpeg.wasm) passes WebAssembly.validate === true
        const openjpegPath = resolve(PROJECT_ROOT, 'node_modules/pdfjs-dist/wasm/openjpeg.wasm');
        const openjpegRaw = fs.readFileSync(openjpegPath);
        expect(WebAssembly.validate(openjpegRaw)).toBe(true);
        const openjpegStripped = stripWasmCustomSections(openjpegRaw);
        expect(WebAssembly.validate(openjpegStripped)).toBe(true);
    });
});
