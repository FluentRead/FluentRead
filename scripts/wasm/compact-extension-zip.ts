/**
 * @file scripts/wasm/compact-extension-zip.ts
 * 文件职责：在 WXT 完成扩展 ZIP 后，无损重压固定 WASM 条目及所有体积达到阈值的 DEFLATE 条目，并提供标准 ZIP 的原生快速解析与 CRC32 校验工具。
 * 主要内容：使用 Node 原生 zlib（inflateRawSync 与 crc32）解析标准单盘 ZIP 的中央目录及本地记录，校验全量条目完整性，原样复制非目标跨度与元数据；通过有界并发的隔离 worker 池使用锁定 Zopfli 参数，按原文摘要去重缓存并复验，逐条校验 CRC/解压字节后原子替换更小的完整 ZIP。
 * 模块边界：仅供构建 hook 与构建期产物校验复用，不改变 WASM、模型、文件名或运行时解码方式；不支持 ZIP64、加密、数据描述符或多盘，所有拒绝均在替换原 ZIP 之前。
 */
import {createHash, randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {availableParallelism} from 'node:os';
import {readFile, open, mkdir, rename, rm, stat, type FileHandle} from 'node:fs/promises';
import {resolve} from 'node:path';
import {Worker} from 'node:worker_threads';
import {crc32 as nativeCrc32, deflateRawSync, inflateRawSync} from 'node:zlib';

const ONNX_WASM_CANDIDATES = [
    'fluent-read-ai/ort-wasm-simd-threaded.jspi.wasm',
    'fluent-read-ai/ort-wasm-simd-threaded.asyncify.wasm',
] as const;
const FIXED_WASM_FILES = [
    'fluent-read-ai/wllama.wasm',
] as const;

function resolveTargetWasmFiles(entries: readonly {name: string}[]): readonly string[] {
    const presentOnnx = ONNX_WASM_CANDIDATES.filter(name => entries.some(entry => entry.name === name));
    requireZip(presentOnnx.length === 1, presentOnnx.length === 0
        ? `缺少固定 WASM 条目（${ONNX_WASM_CANDIDATES.join(' 或 ')}）`
        : `同时包含多个 ONNX WASM 条目：${presentOnnx.join(', ')}`);
    for (const name of FIXED_WASM_FILES) requireZip(entries.some(entry => entry.name === name), `缺少固定 WASM 条目 ${name}`);
    return [presentOnnx[0]!, ...FIXED_WASM_FILES];
}
const COMPRESSOR_VERSION = '1.0.15';
const CACHE_FORMAT = `sha256-zopfli-${COMPRESSOR_VERSION}-deflate-tiered-i5-i1-cap2m-ns64k`;
/** 除两个固定 WASM 外，所有原始体积不少于 1 KiB 的 DEFLATE 条目也纳入无损 Zopfli 重压。 */
export const MIN_COMPACT_ENTRY_BYTES = 1024;
const HUGE_WASM_THRESHOLD_BYTES = 2 * 1024 * 1024;
const MEDIUM_ENTRY_THRESHOLD_BYTES = 64 * 1024;
const DEFAULT_COMPACT_CONCURRENCY = 6;
const MAX_ADAPTIVE_CONCURRENCY = 10;
const FILE_COMPARE_CHUNK_BYTES = 1024 * 1024;

function resolveCompactTargetFiles(entries: readonly StandardZipEntry[], requiredWasmFiles: readonly string[]): readonly string[] {
    const requiredSet = new Set(requiredWasmFiles);
    const extraTargets = entries
        .filter(entry => !requiredSet.has(entry.name) && entry.method === 8 && entry.originalSize >= MIN_COMPACT_ENTRY_BYTES)
        .map(entry => entry.name);
    return [...requiredWasmFiles, ...extraTargets];
}

export interface StandardZipEntry {
    name: string;
    central: Buffer;
    method: number;
    crc32: number;
    localOffset: number;
    dataOffset: number;
    compressedSize: number;
    originalSize: number;
    spanEnd: number;
}
export interface StandardZipLayout {
    entries: StandardZipEntry[];
    centralOffset: number;
    endOffset: number;
    localStart: number;
}
export interface VerifiedStandardZip {
    readonly bytes: Buffer;
    readonly layout: StandardZipLayout;
    readonly decodedEntries: Map<string, Buffer>;
}
export interface CompactExtensionZipOptions {
    cacheDirectory?: string;
    workerTimeoutMs?: number;
    concurrency?: number;
    preVerified?: VerifiedStandardZip;
}
interface ZipLayout extends StandardZipLayout {
    requiredWasmFiles: readonly string[];
    targetFiles: readonly string[];
}
export interface CompactExtensionZipResult {
    beforeBytes: number;
    afterBytes: number;
    savedBytes: number;
    entries: Array<{name: string; originalBytes: number; beforeBytes: number; afterBytes: number; sha256: string; cacheHit: boolean}>;
}

function computeCrc32(bytes: Buffer): number {
    return nativeCrc32(bytes) >>> 0;
}

export type StandardZipUnsupportedCode = 'DATA_DESCRIPTOR' | 'ZIP64';

function requireZip(condition: boolean, message: string, code?: StandardZipUnsupportedCode): asserts condition {
    if (!condition) {
        const error = new Error(`无法无损压缩扩展 ZIP：${message}`) as Error & {code?: StandardZipUnsupportedCode};
        if (code) error.code = code;
        throw error;
    }
}
function inspectExtra(extra: Buffer): void {
    for (let offset = 0; offset < extra.length;) {
        requireZip(offset + 4 <= extra.length, '附加字段不完整');
        const tag = extra.readUInt16LE(offset), size = extra.readUInt16LE(offset + 2);
        requireZip(offset + 4 + size <= extra.length, '附加字段长度无效');
        requireZip(tag !== 1, '不支持 ZIP64', 'ZIP64');
        offset += 4 + size;
    }
}

/** 严格解析标准单盘非加密 ZIP 的目录与本地条目跨度；不依赖目标文件名，供构建校验与重压共用。 */
export function parseStandardZip(bytes: Buffer): StandardZipLayout {
    let endOffset = -1;
    for (let offset = bytes.length - 22; offset >= Math.max(0, bytes.length - 65_557); offset -= 1) {
        if (bytes.readUInt32LE(offset) === 0x06054b50 && offset + 22 + bytes.readUInt16LE(offset + 20) === bytes.length) {
            endOffset = offset; break;
        }
    }
    requireZip(endOffset >= 0, '缺少完整的 EOCD');
    const count = bytes.readUInt16LE(endOffset + 10), centralSize = bytes.readUInt32LE(endOffset + 12);
    const centralOffset = bytes.readUInt32LE(endOffset + 16);
    requireZip(bytes.readUInt16LE(endOffset + 4) === 0 && bytes.readUInt16LE(endOffset + 6) === 0 &&
        bytes.readUInt16LE(endOffset + 8) === count, '不支持多盘 ZIP');
    requireZip(count !== 0xffff && centralSize !== 0xffffffff && centralOffset !== 0xffffffff, '不支持 ZIP64', 'ZIP64');
    requireZip(centralOffset + centralSize === endOffset, '目录位置或长度无效');
    const entries: StandardZipEntry[] = [], names = new Set<string>();
    let cursor = centralOffset;
    for (let index = 0; index < count; index += 1) {
        requireZip(cursor + 46 <= endOffset, '目录记录不完整');
        requireZip(bytes.readUInt32LE(cursor) === 0x02014b50, '目录签名无效');
        const flags = bytes.readUInt16LE(cursor + 8), method = bytes.readUInt16LE(cursor + 10);
        const crc32 = bytes.readUInt32LE(cursor + 16), compressedSize = bytes.readUInt32LE(cursor + 20);
        const originalSize = bytes.readUInt32LE(cursor + 24), localOffset = bytes.readUInt32LE(cursor + 42);
        const nameLength = bytes.readUInt16LE(cursor + 28), extraLength = bytes.readUInt16LE(cursor + 30);
        const length = 46 + nameLength + extraLength + bytes.readUInt16LE(cursor + 32);
        requireZip(cursor + length <= endOffset, '目录可变字段不完整');
        requireZip((flags & 0x41) === 0, '不支持加密 ZIP');
        requireZip((flags & 8) === 0, '不支持数据描述符', 'DATA_DESCRIPTOR');
        requireZip(bytes.readUInt16LE(cursor + 34) === 0, '不支持多盘条目');
        requireZip(compressedSize !== 0xffffffff && originalSize !== 0xffffffff && localOffset !== 0xffffffff, '不支持 ZIP64', 'ZIP64');
        const nameBytes = bytes.subarray(cursor + 46, cursor + 46 + nameLength), name = nameBytes.toString('utf8');
        requireZip(Buffer.from(name, 'utf8').equals(nameBytes) && !names.has(name), '文件名编码无效或重复');
        names.add(name);
        inspectExtra(bytes.subarray(cursor + 46 + nameLength, cursor + 46 + nameLength + extraLength));
        requireZip(localOffset + 30 <= centralOffset, '本地记录位置无效');
        requireZip(bytes.readUInt32LE(localOffset) === 0x04034b50, '本地记录签名无效');
        const localNameLength = bytes.readUInt16LE(localOffset + 26), localExtraLength = bytes.readUInt16LE(localOffset + 28);
        const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
        requireZip(dataOffset + compressedSize <= centralOffset, '本地数据越过目录');
        requireZip(bytes.readUInt16LE(localOffset + 6) === flags &&
            bytes.readUInt16LE(localOffset + 8) === method &&
            bytes.readUInt32LE(localOffset + 14) === crc32 &&
            bytes.readUInt32LE(localOffset + 18) === compressedSize && bytes.readUInt32LE(localOffset + 22) === originalSize,
        '本地记录与目录不一致');
        requireZip(bytes.subarray(localOffset + 30, localOffset + 30 + localNameLength).equals(nameBytes), '本地文件名不一致');
        inspectExtra(bytes.subarray(localOffset + 30 + localNameLength, dataOffset));
        entries.push({name, central: bytes.subarray(cursor, cursor + length), method, crc32, localOffset, dataOffset,
            compressedSize, originalSize, spanEnd: 0});
        cursor += length;
    }
    requireZip(cursor === endOffset, '目录条目数量不一致');
    const localOrder = [...entries].sort((left, right) => left.localOffset - right.localOffset);
    localOrder.forEach((entry, index) => {
        entry.spanEnd = localOrder[index + 1]?.localOffset ?? centralOffset;
        requireZip(entry.dataOffset + entry.compressedSize <= entry.spanEnd, '本地条目重叠');
    });
    return {entries, centralOffset, endOffset, localStart: localOrder[0]?.localOffset ?? centralOffset};
}

/** 使用 Node 原生 zlib 解压单个标准 ZIP 条目并校验其长度与 CRC32（支持 STORE=0 与 DEFLATE=8）。 */
export function readStandardZipEntry(bytes: Buffer, entry: StandardZipEntry): Buffer {
    const payload = bytes.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize);
    let data: Buffer;
    if (entry.method === 0) {
        requireZip(entry.compressedSize === entry.originalSize, `STORE 条目长度不一致：${entry.name}`);
        data = payload;
    } else if (entry.method === 8) {
        try {
            data = inflateRawSync(payload, {maxOutputLength: entry.originalSize + 1});
        } catch {
            throw new Error(`ZIP 条目 DEFLATE 解压或 CRC32 校验失败：${entry.name}`);
        }
        if (data.length !== entry.originalSize) {
            throw new Error(`ZIP 条目解压长度或 CRC32 校验失败：${entry.name}`);
        }
    } else {
        throw new Error(`无法无损压缩扩展 ZIP：不支持的压缩方法 ${entry.method}：${entry.name}`);
    }
    if (computeCrc32(data) !== entry.crc32) {
        throw new Error(`ZIP 条目 CRC32 校验失败：${entry.name}`);
    }
    return data;
}

/** 使用原生 zlib 校验标准 ZIP 中全部条目的解压字节与 CRC32。 */
export function verifyStandardZipCrc32(bytes: Buffer, layout: StandardZipLayout = parseStandardZip(bytes)): StandardZipLayout {
    for (const entry of layout.entries) readStandardZipEntry(bytes, entry);
    return layout;
}

function buildZipLayout(standard: StandardZipLayout): ZipLayout {
    const requiredWasmFiles = resolveTargetWasmFiles(standard.entries);
    const targetFiles = resolveCompactTargetFiles(standard.entries, requiredWasmFiles);
    return {...standard, requiredWasmFiles, targetFiles};
}

function parseZip(bytes: Buffer): ZipLayout {
    return buildZipLayout(parseStandardZip(bytes));
}

function estimateZopfliWeight(byteLength: number): number {
    if (byteLength >= HUGE_WASM_THRESHOLD_BYTES) return byteLength * 10;
    if (byteLength >= MEDIUM_ENTRY_THRESHOLD_BYTES) return byteLength * 5;
    return byteLength;
}

function verifyDeflate(compact: Buffer, original: Buffer): void {
    requireZip(inflateRawSync(compact, {maxOutputLength: original.length + 1}).equals(original), '压缩流解压字节不一致');
}

async function writeAllBuffers(handle: FileHandle, parts: readonly Buffer[]): Promise<void> {
    for (const part of parts) {
        let offset = 0;
        while (offset < part.length) {
            const {bytesWritten} = await handle.write(part, offset, part.length - offset);
            if (bytesWritten <= 0) {
                throw new Error('写入临时文件未推进字节偏移');
            }
            offset += bytesWritten;
        }
    }
}

async function fileEqualsBuffer(file: string, expected: Buffer): Promise<boolean> {
    const handle = await open(file, 'r');
    try {
        const info = await handle.stat();
        if (info.size !== expected.length) return false;
        const chunk = Buffer.allocUnsafe(Math.min(FILE_COMPARE_CHUNK_BYTES, expected.length));
        let offset = 0;
        while (offset < expected.length) {
            const target = Math.min(chunk.length, expected.length - offset);
            const {bytesRead} = await handle.read(chunk, 0, target, offset);
            if (bytesRead === 0) return false;
            if (!chunk.subarray(0, bytesRead).equals(expected.subarray(offset, offset + bytesRead))) return false;
            offset += bytesRead;
        }
        const tail = Buffer.allocUnsafe(1);
        const {bytesRead: extraBytes} = await handle.read(tail, 0, 1, offset);
        return extraBytes === 0;
    } finally {
        await handle.close();
    }
}

async function atomicWrite(
    file: string,
    payload: Buffer | readonly Buffer[],
    validate: () => Promise<void>,
    mode = 0o666,
): Promise<void> {
    const temporary = `${file}.${randomUUID()}.tmp`;
    // 只有成功独占创建后才拥有清理权；碰撞时不能删除别的构建写下的临时文件。
    const handle = await open(temporary, 'wx', mode);
    try {
        try {
            if (Buffer.isBuffer(payload)) await handle.writeFile(payload);
            else await writeAllBuffers(handle, payload);
        } finally {
            await handle.close();
        }
        await validate();
        await rename(temporary, file);
    } catch (error) {
        try {await rm(temporary, {force: true});}
        catch (cleanup) {throw new AggregateError([error, cleanup], '无法清理 ZIP 压缩临时文件');}
        throw error;
    }
}

async function tryReadCachedDeflate(
    original: Buffer,
    sha256: string,
    cache: string,
): Promise<{compact: Buffer; sha256: string; cacheHit: true} | null> {
    const file = resolve(cache, `${sha256}.deflate-cache`);
    let cached: Buffer;
    try {
        cached = await readFile(file);
    } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
        throw error;
    }
    const compact = cached.subarray(32);
    requireZip(cached.length >= 32 && cached.subarray(0, 32).equals(createHash('sha256').update(compact).digest()), 'WASM 压缩缓存校验失败');
    verifyDeflate(compact, original);
    return {compact, sha256, cacheHit: true};
}

async function runWorkerTask(worker: Worker, taskId: number, data: Buffer, timeoutMs: number): Promise<Buffer> {
    return new Promise((resolveResult, reject) => {
        const detach = () => {
            worker.off('message', onMessage);
            worker.off('error', onError);
            worker.off('exit', onExit);
        };
        const finish = (success: boolean, value: unknown) => {
            clearTimeout(timer);
            detach();
            if (success) resolveResult(value as Buffer);
            else reject(value);
        };
        const onError = (error: unknown) => finish(false, error);
        const onExit = (code: number) => finish(false, new Error(`WASM 压缩 worker 提前退出：${code}`));
        const onMessage = (value: unknown) => {
            if (value && typeof value === 'object') {
                const payload = value as {id?: unknown; bytes?: unknown; error?: unknown};
                if (payload.id !== taskId) return;
                if (payload.bytes instanceof Uint8Array) {
                    finish(true, Buffer.from(payload.bytes.buffer, payload.bytes.byteOffset, payload.bytes.byteLength));
                    return;
                }
                if (typeof payload.error === 'string' && payload.error.length > 0) {
                    finish(false, new Error(payload.error));
                    return;
                }
            }
            finish(false, new Error('WASM 压缩 worker 返回了无效数据'));
        };
        const timer = setTimeout(() => finish(false, new Error('WASM 压缩 worker 超时')), timeoutMs);
        worker.on('message', onMessage);
        worker.on('error', onError);
        worker.on('exit', onExit);
        worker.postMessage({id: taskId, data});
    });
}

interface ZopfliMissTask {
    readonly sha256: string;
    readonly bytes: Buffer;
}

async function compressMissesInWorkerPool(
    misses: readonly ZopfliMissTask[],
    root: string,
    cache: string,
    timeoutMs: number,
    concurrencyOverride?: number,
): Promise<Map<string, Buffer>> {
    const results = new Map<string, Buffer>();
    if (misses.length === 0) return results;

    // LPT 调度：超大 WASM（>= 2 MiB）与 5 轮中型块优先启动，避免尾部拖尾。
    const ordered = [...misses].sort((left, right) => estimateZopfliWeight(right.bytes.length) - estimateZopfliWeight(left.bytes.length));
    const hasHugeMiss = ordered.some(item => item.bytes.length >= HUGE_WASM_THRESHOLD_BYTES);
    const defaultConcurrency = Math.min(
        Math.max(1, availableParallelism()),
        hasHugeMiss ? DEFAULT_COMPACT_CONCURRENCY : MAX_ADAPTIVE_CONCURRENCY,
    );
    const effectiveConcurrency = concurrencyOverride ?? defaultConcurrency;
    const poolSize = Math.min(Math.max(1, Math.floor(effectiveConcurrency)), ordered.length);
    const workerScript = resolve(root, 'scripts/wasm/zip-deflate-worker.cjs');

    const workers: Worker[] = [];
    let failed = false;
    let firstError: unknown;
    let cacheDirReady: Promise<void> | undefined;

    try {
        for (let index = 0; index < poolSize; index += 1) {
            const worker = new Worker(workerScript);
            // 保留池生命周期内的兜底 error 监听，避免任务完成至 terminate 之间的迟到 error 触发未捕获异常。
            worker.on('error', () => {});
            workers.push(worker);
        }

        let nextIndex = 0;
        let nextTaskId = 1;
        const runSlot = async (worker: Worker): Promise<void> => {
            while (!failed && nextIndex < ordered.length) {
                const item = ordered[nextIndex]!;
                nextIndex += 1;
                const taskId = nextTaskId;
                nextTaskId += 1;
                try {
                    const compact = await runWorkerTask(worker, taskId, item.bytes, timeoutMs);
                    verifyDeflate(compact, item.bytes);
                    cacheDirReady ??= mkdir(cache, {recursive: true}).then(() => undefined);
                    await cacheDirReady;
                    const file = resolve(cache, `${item.sha256}.deflate-cache`);
                    const digest = createHash('sha256').update(compact).digest();
                    await atomicWrite(file, [digest, compact], async () => {});
                    results.set(item.sha256, compact);
                } catch (error) {
                    if (!failed) {
                        failed = true;
                        firstError = error;
                    }
                    return;
                }
            }
        };

        await Promise.all(workers.map(worker => runSlot(worker)));
    } catch (error) {
        failed = true;
        firstError = error;
    } finally {
        const terminateErrors: unknown[] = [];
        await Promise.all(workers.map(async (worker) => {
            try {
                await worker.terminate();
            } catch (error) {
                terminateErrors.push(error);
            } finally {
                worker.removeAllListeners('message');
                worker.removeAllListeners('error');
                worker.removeAllListeners('exit');
            }
        }));
        if (terminateErrors.length > 0) {
            throw new AggregateError(failed ? [firstError, ...terminateErrors] : terminateErrors, 'WASM 压缩 worker 无法释放');
        }
    }

    if (failed) throw firstError;
    return results;
}
function repack(bytes: Buffer, layout: ZipLayout, replacements: Map<string, Buffer>): Buffer {
    const localOrder = [...layout.entries].sort((left, right) => left.localOffset - right.localOffset);
    const chunks: Buffer[] = [bytes.subarray(0, layout.localStart)], offsets = new Map<string, number>();
    let offset = chunks[0]!.length;
    for (const entry of localOrder) {
        offsets.set(entry.name, offset);
        const replacement = replacements.get(entry.name);
        if (replacement) {
            const header = Buffer.from(bytes.subarray(entry.localOffset, entry.dataOffset));
            header.writeUInt32LE(replacement.length, 18);
            const suffix = bytes.subarray(entry.dataOffset + entry.compressedSize, entry.spanEnd);
            chunks.push(header, replacement, suffix); offset += header.length + replacement.length + suffix.length;
        } else {const span = bytes.subarray(entry.localOffset, entry.spanEnd); chunks.push(span); offset += span.length;}
    }
    const centralOffset = offset;
    for (const entry of layout.entries) {
        const central = Buffer.from(entry.central);
        central.writeUInt32LE(offsets.get(entry.name)!, 42);
        const replacement = replacements.get(entry.name);
        if (replacement) central.writeUInt32LE(replacement.length, 20);
        chunks.push(central);
    }
    const end = Buffer.from(bytes.subarray(layout.endOffset)); end.writeUInt32LE(centralOffset, 16); chunks.push(end);
    return Buffer.concat(chunks);
}

function verifyPreservationInternal(
    original: Buffer,
    output: Buffer,
    verifiedOriginal?: {layout: ZipLayout; decodedEntries: Map<string, Buffer>; verifiedReplacements?: Map<string, Buffer>},
): void {
    const layout = verifiedOriginal?.layout ?? parseZip(original);
    const next = parseZip(output);
    requireZip(next.entries.length === layout.entries.length, '重打包改变了条目数量');
    const end = Buffer.from(output.subarray(next.endOffset)); end.writeUInt32LE(layout.centralOffset, 16);
    requireZip(end.equals(original.subarray(layout.endOffset)), '重打包改变了 EOCD 元数据');
    requireZip(original.subarray(0, layout.localStart).equals(output.subarray(0, next.localStart)), '重打包改变了 ZIP 前缀');
    for (let index = 0; index < layout.entries.length; index += 1) {
        const entry = layout.entries[index]!, rebuilt = next.entries[index]!;
        const metadata = Buffer.from(rebuilt.central); metadata.writeUInt32LE(entry.compressedSize, 20); metadata.writeUInt32LE(entry.localOffset, 42);
        requireZip(metadata.equals(entry.central), '重打包改变了 ZIP 元数据');
        const local = Buffer.from(output.subarray(rebuilt.localOffset, rebuilt.dataOffset)); local.writeUInt32LE(entry.compressedSize, 18);
        requireZip(local.equals(original.subarray(entry.localOffset, entry.dataOffset)), '重打包改变了本地元数据');
        // 非 DEFLATE（如 STORE）条目严禁发生任何本地字节变化。
        if (entry.method !== 8) {
            requireZip(
                original.subarray(entry.localOffset, entry.spanEnd).equals(output.subarray(rebuilt.localOffset, rebuilt.spanEnd)),
                '重打包改变了非目标条目字节');
            if (!verifiedOriginal) readStandardZipEntry(original, entry);
            continue;
        }
        requireZip(original.subarray(entry.dataOffset + entry.compressedSize, entry.spanEnd).equals(
            output.subarray(rebuilt.dataOffset + rebuilt.compressedSize, rebuilt.spanEnd)), '重打包改变了条目尾部字节');
        const beforeBytes = verifiedOriginal?.decodedEntries.get(entry.name) ?? readStandardZipEntry(original, entry);
        const sameStream = output === original || (
            rebuilt.compressedSize === entry.compressedSize &&
            output.subarray(rebuilt.dataOffset, rebuilt.dataOffset + rebuilt.compressedSize).equals(
                original.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize),
            )
        );
        if (!sameStream) {
            const verifiedReplacement = verifiedOriginal?.verifiedReplacements?.get(entry.name);
            if (verifiedReplacement) {
                requireZip(
                    rebuilt.compressedSize === verifiedReplacement.length &&
                    output.subarray(rebuilt.dataOffset, rebuilt.dataOffset + rebuilt.compressedSize).equals(verifiedReplacement),
                    `重打包改变了解压内容：${entry.name}`);
            } else {
                const afterBytes = readStandardZipEntry(output, rebuilt);
                requireZip(afterBytes.equals(beforeBytes), `重打包改变了解压内容：${entry.name}`);
            }
        }
    }
}

/** 独立验证完整 ZIP 的保留契约，也可用于构建产物复核；只允许压缩大小与记录偏移变化。 */
export async function verifyExtensionZipPreservation(original: Buffer, output: Buffer): Promise<void> {
    verifyPreservationInternal(original, output);
}

/** WXT zip:extension:done 调用；返回体积测量，不增加运行时依赖或更改任何条目的解压内容。 */
export async function compactExtensionZip(zipPath: string, root: string,
    options: CompactExtensionZipOptions = {}): Promise<CompactExtensionZipResult> {
    const preVerified = options.preVerified;
    const original = preVerified ? preVerified.bytes : await readFile(zipPath);
    const layout = preVerified ? buildZipLayout(preVerified.layout) : parseZip(original);
    const require = createRequire(resolve(root, 'package.json'));
    const version = JSON.parse(await readFile(require.resolve('@gfx/zopfli/package.json'), 'utf8')).version;
    requireZip(version === COMPRESSOR_VERSION, '压缩器版本与缓存格式不一致');
    const entryByName = new Map(layout.entries.map(entry => [entry.name, entry]));
    for (const name of layout.requiredWasmFiles) {
        const entry = entryByName.get(name)!;
        requireZip(entry.method === 8, `固定 WASM 条目不是 DEFLATE：${name}`);
    }
    const decodedEntries = new Map<string, Buffer>();
    for (const entry of layout.entries) {
        const existing = preVerified?.decodedEntries.get(entry.name);
        decodedEntries.set(entry.name, existing ?? readStandardZipEntry(original, entry));
    }

    const cache = options.cacheDirectory ?? resolve(root, '.wxt/zip-wasm-deflate', CACHE_FORMAT);
    const timeoutMs = options.workerTimeoutMs ?? 180_000;

    // 1) 为所有 >= 1 KiB 目标条目计算内容摘要并按 SHA-256 去重；先探测磁盘缓存，全量命中时零 worker 启动。
    const targetRecords = layout.targetFiles.map(name => {
        const entry = entryByName.get(name)!;
        const bytes = decodedEntries.get(name)!;
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        return {name, entry, bytes, sha256};
    });
    const uniqueBySha256 = new Map<string, Buffer>();
    const firstTargetBySha256 = new Map<string, string>();
    for (const record of targetRecords) {
        if (!uniqueBySha256.has(record.sha256)) {
            uniqueBySha256.set(record.sha256, record.bytes);
            firstTargetBySha256.set(record.sha256, record.name);
        }
    }

    const uniqueEntries = [...uniqueBySha256.entries()];
    const cacheHits = new Array<{compact: Buffer; sha256: string; cacheHit: true} | null>(uniqueEntries.length).fill(null);
    const cacheReadConcurrency = Math.min(Math.max(1, availableParallelism()), MAX_ADAPTIVE_CONCURRENCY, uniqueEntries.length);
    let nextCacheIndex = 0;
    let cacheReadFailed = false;
    let firstCacheError: unknown;
    const readSlot = async (): Promise<void> => {
        while (!cacheReadFailed && nextCacheIndex < uniqueEntries.length) {
            const index = nextCacheIndex;
            nextCacheIndex += 1;
            const [sha256, bytes] = uniqueEntries[index]!;
            try {
                cacheHits[index] = await tryReadCachedDeflate(bytes, sha256, cache);
            } catch (error) {
                if (!cacheReadFailed) {
                    cacheReadFailed = true;
                    firstCacheError = error;
                }
                return;
            }
        }
    };
    await Promise.all(Array.from({length: cacheReadConcurrency}, () => readSlot()));
    if (cacheReadFailed) throw firstCacheError;

    const compactBySha256 = new Map<string, {compact: Buffer; cacheHit: boolean}>();
    const misses: ZopfliMissTask[] = [];
    for (let index = 0; index < uniqueEntries.length; index += 1) {
        const [sha256, bytes] = uniqueEntries[index]!;
        const hit = cacheHits[index];
        if (hit) compactBySha256.set(sha256, {compact: hit.compact, cacheHit: true});
        else misses.push({sha256, bytes});
    }

    const compressedMisses = await compressMissesInWorkerPool(misses, root, cache, timeoutMs, options.concurrency);
    for (const [sha256, compact] of compressedMisses.entries()) {
        compactBySha256.set(sha256, {compact, cacheHit: false});
    }

    const replacements = new Map<string, Buffer>(), entries: CompactExtensionZipResult['entries'] = [];
    for (const {name, entry, bytes, sha256} of targetRecords) {
        const result = compactBySha256.get(sha256)!;
        const deduplicated = firstTargetBySha256.get(sha256) !== name;
        if (result.compact.length < entry.compressedSize) replacements.set(name, result.compact);
        entries.push({
            name,
            originalBytes: bytes.length,
            beforeBytes: entry.compressedSize,
            afterBytes: Math.min(result.compact.length, entry.compressedSize),
            sha256,
            cacheHit: deduplicated || result.cacheHit,
        });
    }

    // 2) 对 < 1 KiB 的小 DEFLATE 条目使用原生 zlib level 9 无损重压（~4ms），保证 WXT 降为 level 1 时 0 字节体积回退。
    const targetSet = new Set(layout.targetFiles);
    for (const entry of layout.entries) {
        if (entry.method !== 8 || targetSet.has(entry.name) || entry.originalSize >= MIN_COMPACT_ENTRY_BYTES) continue;
        const bytes = decodedEntries.get(entry.name)!;
        const compact = deflateRawSync(bytes, {level: 9});
        if (compact.length < entry.compressedSize) {
            verifyDeflate(compact, bytes);
            replacements.set(entry.name, compact);
        }
    }

    const output = replacements.size > 0 ? repack(original, layout, replacements) : original;
    verifyPreservationInternal(original, output, {layout, decodedEntries, verifiedReplacements: replacements});
    const validate = async () => requireZip(await fileEqualsBuffer(zipPath, original), '压缩期间 ZIP 已被其他任务改写');
    if (output !== original) {
        const mode = (await stat(zipPath)).mode;
        await atomicWrite(zipPath, output, validate, mode);
    } else await validate();
    return {beforeBytes: original.length, afterBytes: output.length, savedBytes: original.length - output.length, entries};
}
