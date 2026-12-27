/**
 * @file scripts/wasm/wasm-section-strip.ts
 * 文件职责：提供纯 TypeScript、严格校验的 WebAssembly 二进制段解析器与无损非语义自定义段剥离工具。
 * 主要内容：
 * - 校验 8 字节 WASM 魔数与版本号（`\0asm` + v1），按规范 §5.2.2 严格解析无符号 32 位 LEB128（允许 1-5 字节规范补零编码，拒绝截断与溢出）；
 * - 提供 `stripWasmCustomSections` 仅移除显式允许的非语义自定义段（`sourceMappingURL`、`external_debug_info`、`name`、`producers`、`linking`、`.debug_*`、`reloc.*`），将其余全部语义段（`type`/`import`/`function`/`table`/`memory`/`global`/`export`/`start`/`element`/`code`/`data`/`datacount`/`tag` 等）及未列名的自定义段逐字节原样拷贝；
 * - 提供 `inspectWasmBinary` 输出段结构摘要、自定义段名称、导出函数列表与总字节数；
 * - 提供 `prepareStrippedWasmFile` 将剥离并经 `WebAssembly.validate` 复验后的二进制按内容 SHA-256 缓存至 `.wxt/wasm-stripped/`。
 * 模块边界：纯构建期二进制处理工具，不修改原始 `node_modules` 资产，也不引入任何外部 WASM 工具链依赖。
 */
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {basename, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const RACY_CLEAN_WINDOW_NS = 1_000_000_000n;
let cachedStripperCodeHash: string | undefined;

function getStripperCodeHash(): string {
    if (cachedStripperCodeHash === undefined) {
        const selfBytes = fs.readFileSync(fileURLToPath(import.meta.url));
        cachedStripperCodeHash = createHash('sha256').update(selfBytes).digest('hex').slice(0, 16);
    }
    return cachedStripperCodeHash;
}

function isEnoentError(error: unknown): boolean {
    return typeof error === 'object' && error !== null && (error as {code?: unknown}).code === 'ENOENT';
}

const WASM_HEADER = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
const UTF8_DECODER = new TextDecoder('utf-8', {fatal: true});

const SECTION_KIND_NAMES: Readonly<Record<number, string>> = {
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

/** 默认允许无损剥离的非语义 WebAssembly 自定义段白名单（`.debug_*` 与 `reloc.*` 匹配对应前缀段）。 */
export const DEFAULT_STRIPPABLE_CUSTOM_SECTIONS: ReadonlySet<string> = new Set([
    'sourceMappingURL',
    'external_debug_info',
    'name',
    'producers',
    'linking',
    '.debug_*',
    'reloc.*',
]);

export interface WasmSectionInfo {
    readonly id: number;
    readonly kind: string;
    readonly offset: number;
    readonly totalBytes: number;
    readonly payloadBytes: number;
    readonly customName?: string;
}

export interface WasmBinaryInspection {
    readonly totalBytes: number;
    readonly sections: readonly WasmSectionInfo[];
    readonly customSections: readonly string[];
    readonly exportedFunctions: readonly string[];
}

interface ParsedSection {
    readonly id: number;
    readonly kind: string;
    readonly offset: number;
    readonly end: number;
    readonly payloadStart: number;
    readonly payloadBytes: number;
    readonly customName?: string;
}

function assertWasmHeader(bytes: Uint8Array): void {
    if (bytes.byteLength < WASM_HEADER.byteLength) {
        throw new Error(`Invalid WebAssembly binary: expected at least 8 header bytes, got ${bytes.byteLength}`);
    }
    for (let i = 0; i < 4; i += 1) {
        if (bytes[i] !== WASM_HEADER[i]) {
            throw new Error('Invalid WebAssembly binary: bad magic header (expected \\0asm)');
        }
    }
    for (let i = 4; i < 8; i += 1) {
        if (bytes[i] !== WASM_HEADER[i]) {
            throw new Error('Unsupported WebAssembly binary version (expected version 1)');
        }
    }
}

function readVarUint32(bytes: Uint8Array, start: number, limit: number, context: string): {value: number; next: number} {
    let value = 0;
    let shift = 0;
    let offset = start;
    let count = 0;

    while (true) {
        if (offset >= limit) {
            throw new Error(`Truncated LEB128 integer while reading ${context} at byte ${offset}`);
        }
        const byte = bytes[offset++]!;
        count += 1;
        if (count === 5 && (byte & 0xf0) !== 0) {
            throw new Error(`Overflowing LEB128 uint32 while reading ${context} at byte ${offset - 1}`);
        }
        const low = byte & 0x7f;
        value = (value + low * (2 ** shift)) >>> 0;
        if ((byte & 0x80) === 0) {
            return {value, next: offset};
        }
        shift += 7;
    }
}

function decodeUtf8Slice(bytes: Uint8Array, start: number, end: number, context: string): string {
    try {
        return UTF8_DECODER.decode(bytes.subarray(start, end));
    } catch {
        throw new Error(`Invalid UTF-8 string while reading ${context} at byte ${start}`);
    }
}

function parseSections(bytes: Uint8Array): ParsedSection[] {
    assertWasmHeader(bytes);
    const sections: ParsedSection[] = [];
    let offset = WASM_HEADER.byteLength;

    while (offset < bytes.byteLength) {
        const sectionOffset = offset;
        const id = bytes[offset++]!;
        const {value: payloadBytes, next: payloadStart} = readVarUint32(
            bytes,
            offset,
            bytes.byteLength,
            `section #${sections.length} (id=${id}) length`,
        );
        const end = payloadStart + payloadBytes;
        if (end > bytes.byteLength) {
            throw new Error(
                `Truncated WebAssembly section (id=${id}) at byte ${sectionOffset}: declared ${payloadBytes} payload bytes, only ${bytes.byteLength - payloadStart} remaining`,
            );
        }

        let customName: string | undefined;
        if (id === 0) {
            const {value: nameLength, next: nameStart} = readVarUint32(
                bytes,
                payloadStart,
                end,
                `custom section name length at byte ${payloadStart}`,
            );
            const nameEnd = nameStart + nameLength;
            if (nameEnd > end) {
                throw new Error(`Truncated custom section name at byte ${sectionOffset}`);
            }
            customName = decodeUtf8Slice(bytes, nameStart, nameEnd, `custom section name at byte ${sectionOffset}`);
        }

        sections.push({
            id,
            kind: SECTION_KIND_NAMES[id] ?? `unknown(${id})`,
            offset: sectionOffset,
            end,
            payloadStart,
            payloadBytes,
            customName,
        });
        offset = end;
    }

    return sections;
}

function parseExportedFunctions(bytes: Uint8Array, section: ParsedSection): string[] {
    const exportedFunctions: string[] = [];
    const {value: count, next: afterCount} = readVarUint32(
        bytes,
        section.payloadStart,
        section.end,
        'export section count',
    );
    let offset = afterCount;

    for (let i = 0; i < count; i += 1) {
        const {value: nameLen, next: nameStart} = readVarUint32(bytes, offset, section.end, `export #${i} name length`);
        const nameEnd = nameStart + nameLen;
        if (nameEnd >= section.end) {
            throw new Error(`Truncated export entry #${i} at byte ${offset}`);
        }
        const name = decodeUtf8Slice(bytes, nameStart, nameEnd, `export #${i} name`);
        const kind = bytes[nameEnd]!;
        const {next: afterIndex} = readVarUint32(bytes, nameEnd + 1, section.end, `export #${i} index`);
        if (kind === 0x00) {
            exportedFunctions.push(name);
        }
        offset = afterIndex;
    }

    if (offset !== section.end) {
        throw new Error(`Unexpected trailing bytes in export section (${section.end - offset} bytes remaining)`);
    }
    return exportedFunctions;
}

function shouldStripCustomSection(name: string, sectionsToStrip: ReadonlySet<string>): boolean {
    return sectionsToStrip.has(name)
        || (sectionsToStrip.has('.debug_*') && name.startsWith('.debug_'))
        || (sectionsToStrip.has('reloc.*') && name.startsWith('reloc.'));
}

/** 校验并解析 WebAssembly 二进制结构，返回全部段摘要、自定义段名称、导出函数列表及总字节数。 */
export function inspectWasmBinary(bytes: Uint8Array): WasmBinaryInspection {
    const parsed = parseSections(bytes);
    const customSections: string[] = [];
    const exportedFunctions: string[] = [];

    for (const section of parsed) {
        if (section.customName !== undefined) {
            customSections.push(section.customName);
        } else if (section.id === 7) {
            exportedFunctions.push(...parseExportedFunctions(bytes, section));
        }
    }

    return {
        totalBytes: bytes.byteLength,
        sections: parsed.map((section) => ({
            id: section.id,
            kind: section.kind,
            offset: section.offset,
            totalBytes: section.end - section.offset,
            payloadBytes: section.payloadBytes,
            ...(section.customName === undefined ? {} : {customName: section.customName}),
        })),
        customSections,
        exportedFunctions,
    };
}

/**
 * 无损剥离 WebAssembly 二进制中显式允许的非语义自定义段，
 * 保留 8 字节文件头、全部语义段及未列名的自定义段逐字节原样不变。
 */
export function stripWasmCustomSections(
    bytes: Uint8Array,
    sectionsToStrip: ReadonlySet<string> = DEFAULT_STRIPPABLE_CUSTOM_SECTIONS,
): Uint8Array<ArrayBuffer> {
    const parsed = parseSections(bytes);
    const keptSlices: Uint8Array[] = [bytes.subarray(0, WASM_HEADER.byteLength)];
    let outputBytes = WASM_HEADER.byteLength;

    for (const section of parsed) {
        if (section.id === 0 && shouldStripCustomSection(section.customName!, sectionsToStrip)) {
            continue;
        }
        const slice = bytes.subarray(section.offset, section.end);
        keptSlices.push(slice);
        outputBytes += slice.byteLength;
    }

    const result = new Uint8Array(outputBytes);
    let cursor = 0;
    for (const slice of keptSlices) {
        result.set(slice, cursor);
        cursor += slice.byteLength;
    }
    return result;
}

interface StrippedWasmSidecarMeta {
    readonly srcPath: string;
    readonly size: string;
    readonly mtimeNs: string;
    readonly ctimeNs: string;
    readonly ino: string;
    readonly sectionsKey: string;
    readonly codeHash: string;
    readonly outputFile: string;
}

function writeAtomicFile(targetPath: string, data: Uint8Array | string): void {
    const tempPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
    try {
        fs.writeFileSync(tempPath, data);
        fs.renameSync(tempPath, targetPath);
    } catch (error) {
        fs.rmSync(tempPath, {force: true});
        throw error;
    }
}

function isRacyCleanStat(srcStat: fs.BigIntStats): boolean {
    const nowNs = BigInt(Date.now()) * 1_000_000n;
    return nowNs - srcStat.mtimeNs >= RACY_CLEAN_WINDOW_NS
        && nowNs - srcStat.ctimeNs >= RACY_CLEAN_WINDOW_NS;
}

function readMatchingSidecarOutput(
    cacheDir: string,
    sidecarPath: string,
    resolvedSrcPath: string,
    srcStat: fs.BigIntStats,
    sectionsKey: string,
    codeHash: string,
    cacheName: string,
): string | null {
    if (!isRacyCleanStat(srcStat)) return null;
    let rawMeta: string;
    try {
        rawMeta = fs.readFileSync(sidecarPath, 'utf8');
    } catch (error) {
        if (isEnoentError(error)) return null;
        throw error;
    }
    let parsed: Partial<StrippedWasmSidecarMeta>;
    try {
        parsed = JSON.parse(rawMeta) as Partial<StrippedWasmSidecarMeta>;
    } catch {
        return null;
    }
    if (parsed.srcPath !== resolvedSrcPath
        || parsed.size !== srcStat.size.toString()
        || parsed.mtimeNs !== srcStat.mtimeNs.toString()
        || parsed.ctimeNs !== srcStat.ctimeNs.toString()
        || parsed.ino !== srcStat.ino.toString()
        || parsed.sectionsKey !== sectionsKey
        || parsed.codeHash !== codeHash
        || typeof parsed.outputFile !== 'string'
        || !parsed.outputFile
        || basename(parsed.outputFile) !== parsed.outputFile
        || !parsed.outputFile.endsWith(`-${cacheName}`)) {
        return null;
    }
    const outputPath = resolve(cacheDir, parsed.outputFile);
    try {
        return fs.statSync(outputPath).isFile() ? outputPath : null;
    } catch (error) {
        if (isEnoentError(error)) return null;
        throw error;
    }
}

function writeSidecarMeta(
    sidecarPath: string,
    resolvedSrcPath: string,
    srcStat: fs.BigIntStats,
    sectionsKey: string,
    codeHash: string,
    outputFile: string,
): void {
    const meta: StrippedWasmSidecarMeta = {
        srcPath: resolvedSrcPath,
        size: srcStat.size.toString(),
        mtimeNs: srcStat.mtimeNs.toString(),
        ctimeNs: srcStat.ctimeNs.toString(),
        ino: srcStat.ino.toString(),
        sectionsKey,
        codeHash,
        outputFile,
    };
    writeAtomicFile(sidecarPath, JSON.stringify(meta));
}

/**
 * 剥离指定 `.wasm` 文件的非语义自定义段，经 `WebAssembly.validate` 复验后按内容 SHA-256 与插件源码摘要缓存于 `.wxt/wasm-stripped/` 并返回缓存路径。
 * 使用 `(srcPath, size, mtimeNs, ctimeNs, ino, sectionsKey, codeHash)` sidecar 元数据及 1s racy-clean 保护跳过热构建的全量读取与哈希计算；sidecar 缺失、过期或损坏时回退至完整 SHA-256 校验。
 */
export function prepareStrippedWasmFile(
    root: string,
    srcPath: string,
    cacheName: string,
    sectionsToStrip: ReadonlySet<string> = DEFAULT_STRIPPABLE_CUSTOM_SECTIONS,
): string {
    if (!cacheName || basename(cacheName) !== cacheName || !cacheName.endsWith('.wasm')) {
        throw new Error(`Invalid stripped WASM cache filename: ${cacheName}`);
    }
    const resolvedSrcPath = resolve(srcPath);
    const sectionsKey = [...sectionsToStrip].sort().join('\0');
    const codeHash = getStripperCodeHash();
    const cacheDir = resolve(root, '.wxt/wasm-stripped');
    const metaHash = createHash('sha256')
        .update(resolvedSrcPath)
        .update('\0')
        .update(sectionsKey)
        .update('\0')
        .update(codeHash)
        .update('\0')
        .update(cacheName)
        .digest('hex')
        .slice(0, 16);
    const sidecarPath = resolve(cacheDir, `${metaHash}-${cacheName}.meta.json`);
    const srcStat = fs.statSync(resolvedSrcPath, {bigint: true});
    const sidecarHit = readMatchingSidecarOutput(cacheDir, sidecarPath, resolvedSrcPath, srcStat, sectionsKey, codeHash, cacheName);
    if (sidecarHit) {
        return sidecarHit;
    }

    const raw = fs.readFileSync(resolvedSrcPath);
    const hash = createHash('sha256')
        .update(raw)
        .update('\0')
        .update(sectionsKey)
        .update('\0')
        .update(codeHash)
        .digest('hex')
        .slice(0, 16);

    const outputFile = `${hash}-${cacheName}`;
    const outputPath = resolve(cacheDir, outputFile);
    if (fs.existsSync(outputPath)) {
        writeSidecarMeta(sidecarPath, resolvedSrcPath, srcStat, sectionsKey, codeHash, outputFile);
        return outputPath;
    }

    const stripped = stripWasmCustomSections(raw, sectionsToStrip);
    if (WebAssembly.validate(raw) && !WebAssembly.validate(stripped)) {
        throw new Error(`Stripped WebAssembly binary failed WebAssembly.validate: ${cacheName}`);
    }
    fs.mkdirSync(cacheDir, {recursive: true});
    writeAtomicFile(outputPath, stripped);
    writeSidecarMeta(sidecarPath, resolvedSrcPath, srcStat, sectionsKey, codeHash, outputFile);
    return outputPath;
}
