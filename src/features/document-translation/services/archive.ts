/**
 * @file src/features/document-translation/services/archive.ts
 * 文件职责：为文档及批量 ZIP 导出提供可取消、可报告进度的归档编码边界。
 * 主要内容：消费 JSZip 的公开流接口，按块累积结果并支持直接封装为 Blob（generateDocumentArchiveBlob）避免大文件二次连续内存合并；取消时暂停流并释放块；读取标准及 ZIP64 中央目录的压缩方式，只给未修改且名称可确认的原 STORE 条目保留无压缩提示，避免媒体重压；提供已压缩媒体/文档路径判定辅助以跳过无意义的二次压缩；重复名称以最后条目为准，未知编码或损坏元数据退回普通生成。
 * 模块边界：只负责归档字节、压缩提示和资源生命周期，不解析文档、调用翻译或维护界面状态；调用方提供已修改的路径并保留原有大小/条目安全检查，不依赖 JSZip 私有压缩数据。
 */
import type JSZip from 'jszip';
import {deflateRaw} from 'pako';
import {
    ARCHIVE_ENTRY_LIMIT,
    ARCHIVE_MAX_COMPRESSION_RATIO,
    ARCHIVE_MEDIA_ENTRY_BYTES_LIMIT,
    ARCHIVE_RATIO_CHECK_MIN_BYTES,
    ARCHIVE_STREAM_RATIO_CHECK_MIN_BYTES,
    ARCHIVE_TEXT_ENTRY_BYTES_LIMIT,
    ARCHIVE_TOTAL_BYTES_LIMIT,
    isArchiveMediaEntry,
} from './binaryShared';

export interface DocumentArchiveControls {
    signal?: AbortSignal;
    onProgress?: (percent: number) => void;
}

export interface SpliceArchiveEntry {
    readonly data: string | Uint8Array;
    readonly compression?: 'STORE' | 'DEFLATE';
}

export interface SpliceDocumentArchiveOptions {
    readonly mimeType?: string;
    readonly compressionLevel?: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
    readonly firstEntryName?: string;
}

const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let index = 0; index < 256; index += 1) {
        let value = index;
        for (let bit = 0; bit < 8; bit += 1) {
            value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
        }
        table[index] = value >>> 0;
    }
    return table;
})();

function crc32(bytes: Uint8Array): number {
    let crc = 0xffffffff;
    for (let index = 0; index < bytes.length; index += 1) {
        crc = CRC32_TABLE[(crc ^ bytes[index]!) & 0xff]! ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

interface ParsedCentralEntry {
    readonly name: string;
    readonly rawName: Uint8Array;
    readonly flags: number;
    readonly method: number;
    readonly dosTime: number;
    readonly dosDate: number;
    readonly crc32: number;
    readonly compressedSize: number;
    readonly uncompressedSize: number;
    readonly internalAttrs: number;
    readonly externalAttrs: number;
    readonly localHeaderOffset: number;
    readonly hasZip64Field: boolean;
}

const UTF8_ENCODER = new TextEncoder();

const COMPRESSED_ARCHIVE_DOCUMENT_PATTERN = /\.(?:docx|pptx|xlsx|epub|pdf|zip|gz|bz2|xz|7z|rar)$/iu;

/** 判断路径是否为已压缩的媒体或容器文件，新建归档时直接 STORE 避免白耗 CPU。 */
export function isCompressedArchiveMedia(path: string): boolean {
    return isArchiveMediaEntry(path) || COMPRESSED_ARCHIVE_DOCUMENT_PATTERN.test(path);
}

function readUint64Safe(view: DataView, offset: number): number {
    const low = view.getUint32(offset, true);
    const high = view.getUint32(offset + 4, true);
    const value = high * 0x100000000 + low;
    return Number.isSafeInteger(value) ? value : -1;
}

function resolveCentralDirectory(
    view: DataView,
    end: number,
): {count: number; length: number; start: number} | null {
    const disk = view.getUint16(end + 4, true);
    const cdDisk = view.getUint16(end + 6, true);
    const diskCount = view.getUint16(end + 8, true);
    const count = view.getUint16(end + 10, true);
    const length = view.getUint32(end + 12, true);
    const start = view.getUint32(end + 16, true);
    const isZip64 = count === 0xffff || diskCount === 0xffff || start === 0xffffffff || length === 0xffffffff;
    if (!isZip64) {
        if (disk || cdDisk || diskCount !== count || start + length > end) return null;
        return {count, length, start};
    }
    const locator = end - 20;
    if (locator < 0 || view.getUint32(locator, true) !== 0x07064b50) return null;
    if (view.getUint32(locator + 4, true) !== 0 || view.getUint32(locator + 16, true) > 1) return null;
    const eocd64 = readUint64Safe(view, locator + 8);
    if (eocd64 < 0 || eocd64 + 56 > locator || view.getUint32(eocd64, true) !== 0x06064b50) return null;
    if (view.getUint32(eocd64 + 16, true) !== 0 || view.getUint32(eocd64 + 20, true) !== 0) return null;
    const count64 = readUint64Safe(view, eocd64 + 32);
    const diskCount64 = readUint64Safe(view, eocd64 + 24);
    const length64 = readUint64Safe(view, eocd64 + 40);
    const start64 = readUint64Safe(view, eocd64 + 48);
    if (count64 < 0 || diskCount64 !== count64 || length64 < 0 || start64 < 0 || start64 + length64 > eocd64) return null;
    return {count: count64, length: length64, start: start64};
}

function parseCentralDirectoryEntries(bytes: Uint8Array): ParsedCentralEntry[] | null {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let end = -1;
    for (let index = bytes.length - 22; index >= Math.max(0, bytes.length - 65_557); index -= 1) {
        if (view.getUint32(index, true) === 0x06054b50 && index + 22 + view.getUint16(index + 20, true) === bytes.length) {end = index; break;}
    }
    if (end < 0) return null;
    const cd = resolveCentralDirectory(view, end);
    if (!cd) return null;
    const {count, length, start} = cd;
    const entries: ParsedCentralEntry[] = [];
    const decoder = new TextDecoder('utf-8', {fatal: true});
    let offset = start;
    for (let index = 0; index < count; index += 1) {
        if (offset + 46 > start + length || view.getUint32(offset, true) !== 0x02014b50) return null;
        const flags = view.getUint16(offset + 8, true);
        const method = view.getUint16(offset + 10, true);
        const dosTime = view.getUint16(offset + 12, true);
        const dosDate = view.getUint16(offset + 14, true);
        const entryCrc32 = view.getUint32(offset + 16, true);
        const compressedSize = view.getUint32(offset + 20, true);
        const uncompressedSize = view.getUint32(offset + 24, true);
        const nameLength = view.getUint16(offset + 28, true);
        const extraLength = view.getUint16(offset + 30, true);
        const commentLength = view.getUint16(offset + 32, true);
        const internalAttrs = view.getUint16(offset + 36, true);
        const externalAttrs = view.getUint32(offset + 38, true);
        const localHeaderOffset = view.getUint32(offset + 42, true);
        const next = offset + 46 + nameLength + extraLength + commentLength;
        if (next > start + length) return null;
        const rawName = bytes.subarray(offset + 46, offset + 46 + nameLength);
        let unicodeOverride = false;
        let hasZip64Field = compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff;
        for (let extra = offset + 46 + nameLength; extra + 4 <= offset + 46 + nameLength + extraLength;) {
            const tag = view.getUint16(extra, true);
            const size = view.getUint16(extra + 2, true);
            if (extra + 4 + size > offset + 46 + nameLength + extraLength) return null;
            if (tag === 0x7075) unicodeOverride = true;
            if (tag === 0x0001) hasZip64Field = true;
            extra += 4 + size;
        }
        // Unknown name decoders could alias a later entry onto an earlier path; leave the whole archive to JSZip.
        if (!(flags & 0x800) && (unicodeOverride || rawName.some(value => value >= 0x80))) return null;
        let name: string;
        try {name = decoder.decode(rawName);} catch {return null;}
        entries.push({
            name, rawName, flags, method, dosTime, dosDate, crc32: entryCrc32,
            compressedSize, uncompressedSize, internalAttrs, externalAttrs, localHeaderOffset, hasZip64Field,
        });
        offset = next;
    }
    return entries;
}

/** Keep unchanged STORE entries in their original compression mode, without inflating media just to deflate it again. */
export function preserveStoredDocumentEntries(zip: JSZip, bytes: Uint8Array, changedPaths: ReadonlySet<string>): void {
    // Compression hints come from the ZIP central directory (standard & ZIP64), not JSZip's private compressed-data objects.
    // Unsupported/malformed metadata is left to JSZip's normal generation path and the caller's archive safety checks.
    const entries = parseCentralDirectoryEntries(bytes);
    if (!entries) return;
    const methods = new Map<string, number>();
    for (const entry of entries) methods.set(entry.name, entry.method);
    for (const [name, method] of methods) {
        const entry = zip.file(name);
        // JSZip keeps the final duplicate and sanitizes path components; hints must identify that exact original name.
        if (method === 0 && entry?.unsafeOriginalName === name && !changedPaths.has(name)) entry.options.compression = 'STORE';
    }
}

interface SplicePlan {
    readonly existingByName: Map<string, {entry: ParsedCentralEntry; dataStart: number}>;
    readonly orderedNames: string[];
}

function prepareSplicePlan(
    source: Uint8Array,
    replacements: ReadonlyMap<string, SpliceArchiveEntry>,
    options: SpliceDocumentArchiveOptions,
    controls: DocumentArchiveControls,
): SplicePlan | null {
    if (controls.signal?.aborted) throw controls.signal.reason;
    const parsed = parseCentralDirectoryEntries(source);
    if (!parsed || parsed.length === 0) return null;

    const view = new DataView(source.buffer, source.byteOffset, source.byteLength);
    const seen = new Set<string>();
    const existingByName = new Map<string, {entry: ParsedCentralEntry; dataStart: number}>();
    const orderedNames: string[] = [];
    for (const entry of parsed) {
        if (seen.has(entry.name) || entry.hasZip64Field || (entry.flags & 0x1) !== 0) return null;
        if (entry.localHeaderOffset + 30 > source.length || view.getUint32(entry.localHeaderOffset, true) !== 0x04034b50) return null;
        const localNameLen = view.getUint16(entry.localHeaderOffset + 26, true);
        const localExtraLen = view.getUint16(entry.localHeaderOffset + 28, true);
        const dataStart = entry.localHeaderOffset + 30 + localNameLen + localExtraLen;
        if (dataStart + entry.compressedSize > source.length) return null;
        seen.add(entry.name);
        existingByName.set(entry.name, {entry, dataStart});
        orderedNames.push(entry.name);
    }
    for (const name of replacements.keys()) {
        if (!seen.has(name)) {
            seen.add(name);
            orderedNames.push(name);
        }
    }
    if (options.firstEntryName) {
        const firstIdx = orderedNames.indexOf(options.firstEntryName);
        if (firstIdx > 0) {
            orderedNames.splice(firstIdx, 1);
            orderedNames.unshift(options.firstEntryName);
        }
    }
    return {existingByName, orderedNames};
}

/** 在跳过 JSZip.loadAsync 前按中央目录复核压缩项上限、单文件上限与压缩比；ZIP64/加密/畸形时返回 false 交由 JSZip。 */
export function assertArchiveSafetyFromBytes(
    bytes: Uint8Array,
    label: 'ePub' | 'DOCX' | 'PPTX' | 'XLSX',
): boolean {
    const entries = parseCentralDirectoryEntries(bytes);
    if (!entries || entries.length === 0) return false;
    if (entries.length > ARCHIVE_ENTRY_LIMIT) {
        throw new Error(`${label} 文件包含过多压缩项，已停止解析`);
    }
    const seen = new Set<string>();
    let totalBytes = 0;
    for (const entry of entries) {
        if (seen.has(entry.name) || entry.hasZip64Field || (entry.flags & 0x1) !== 0) return false;
        seen.add(entry.name);
        const entryLimit = isArchiveMediaEntry(entry.name) ? ARCHIVE_MEDIA_ENTRY_BYTES_LIMIT : ARCHIVE_TEXT_ENTRY_BYTES_LIMIT;
        if (entry.uncompressedSize > entryLimit) {
            throw new Error(`${label} 文件中的单个内容项过大，已停止解析`);
        }
        totalBytes += entry.uncompressedSize;
    }
    if (totalBytes > ARCHIVE_TOTAL_BYTES_LIMIT) {
        throw new Error(`${label} 文件解压后内容过大，已停止解析`);
    }
    if (
        bytes.byteLength > 0
        && totalBytes > ARCHIVE_RATIO_CHECK_MIN_BYTES
        && totalBytes / bytes.byteLength > ARCHIVE_MAX_COMPRESSION_RATIO
    ) {
        throw new Error(`${label} 文件压缩比异常过高，已停止解析`);
    }
    return true;
}

async function readStreamBytesBounded(
    stream: ReadableStream<Uint8Array>,
    compressedSize: number,
    signal?: AbortSignal,
): Promise<Uint8Array> {
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (true) {
            signal?.throwIfAborted();
            const {done, value} = await reader.read();
            if (done) break;
            total += value.byteLength;
            const exceedsRatio = compressedSize > 0
                && total > ARCHIVE_STREAM_RATIO_CHECK_MIN_BYTES
                && total / compressedSize > ARCHIVE_MAX_COMPRESSION_RATIO;
            if (total > ARCHIVE_TEXT_ENTRY_BYTES_LIMIT || exceedsRatio) {
                throw new Error('压缩项实际解压内容过大，已停止解析');
            }
            chunks.push(value);
        }
    } finally {
        void reader.cancel().catch(() => undefined);
        reader.releaseLock();
    }
    const output = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        output.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return output;
}

/** 无需 JSZip.loadAsync 直接读取标准 ZIP 内单个文本条目（受同样解压大小与压缩比保护）；不支持或缺失时返回 null。 */
export async function readArchiveEntryTextFromBytes(
    source: Uint8Array,
    path: string,
    signal?: AbortSignal,
): Promise<string | null> {
    signal?.throwIfAborted();
    const entries = parseCentralDirectoryEntries(source);
    if (!entries || entries.length === 0) return null;
    const matched = entries.filter(entry => entry.name === path);
    if (matched.length !== 1) return null;
    const entry = matched[0]!;
    if (entry.hasZip64Field || (entry.flags & 0x1) !== 0) return null;
    const view = new DataView(source.buffer, source.byteOffset, source.byteLength);
    if (entry.localHeaderOffset + 30 > source.length || view.getUint32(entry.localHeaderOffset, true) !== 0x04034b50) return null;
    const localNameLen = view.getUint16(entry.localHeaderOffset + 26, true);
    const localExtraLen = view.getUint16(entry.localHeaderOffset + 28, true);
    const dataStart = entry.localHeaderOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + entry.compressedSize > source.length) return null;
    const slice = source.subarray(dataStart, dataStart + entry.compressedSize);
    const decoder = new TextDecoder('utf-8', {ignoreBOM: true});
    if (entry.method === 0) {
        if (slice.byteLength > ARCHIVE_TEXT_ENTRY_BYTES_LIMIT) {
            throw new Error('压缩项实际解压内容过大，已停止解析');
        }
        return decoder.decode(slice);
    }
    if (entry.method === 8 && typeof DecompressionStream === 'function') {
        const stream = new Blob([slice as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
        const inflated = await readStreamBytesBounded(stream, entry.compressedSize, signal);
        return decoder.decode(inflated);
    }
    return null;
}

async function compressDeflateRawAsync(
    rawBytes: Uint8Array,
    level: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9,
    signal?: AbortSignal,
): Promise<Uint8Array> {
    if (typeof CompressionStream !== 'function') {
        return deflateRaw(rawBytes, {level});
    }
    signal?.throwIfAborted();
    const stream = new Blob([rawBytes as BlobPart]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (true) {
            signal?.throwIfAborted();
            const {done, value} = await reader.read();
            if (done) break;
            chunks.push(value);
            total += value.byteLength;
        }
    } finally {
        void reader.cancel().catch(() => undefined);
        reader.releaseLock();
    }
    const compressed = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        compressed.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return compressed;
}

interface PreparedEntryData {
    readonly rawName: Uint8Array;
    readonly flags: number;
    readonly method: number;
    readonly dosTime: number;
    readonly dosDate: number;
    readonly entryCrc: number;
    readonly compressed: Uint8Array;
    readonly uncompressedSize: number;
    readonly internalAttrs: number;
    readonly externalAttrs: number;
}

function finalizeSplicedChunks(
    prepared: readonly PreparedEntryData[],
    controls: DocumentArchiveControls,
): {chunks: Uint8Array[]; length: number} {
    const chunks: Uint8Array[] = [];
    const centralChunks: Uint8Array[] = [];
    let offset = 0;
    let centralSize = 0;
    const total = prepared.length;

    for (let index = 0; index < total; index += 1) {
        if (controls.signal?.aborted) throw controls.signal.reason;
        const item = prepared[index]!;
        const localOffset = offset;
        const localHeader = new Uint8Array(30 + item.rawName.byteLength);
        const lhView = new DataView(localHeader.buffer);
        lhView.setUint32(0, 0x04034b50, true);
        lhView.setUint16(4, 20, true);
        lhView.setUint16(6, item.flags, true);
        lhView.setUint16(8, item.method, true);
        lhView.setUint16(10, item.dosTime, true);
        lhView.setUint16(12, item.dosDate, true);
        lhView.setUint32(14, item.entryCrc, true);
        lhView.setUint32(18, item.compressed.byteLength, true);
        lhView.setUint32(22, item.uncompressedSize, true);
        lhView.setUint16(26, item.rawName.byteLength, true);
        lhView.setUint16(28, 0, true);
        localHeader.set(item.rawName, 30);

        chunks.push(localHeader, item.compressed);
        offset += localHeader.byteLength + item.compressed.byteLength;

        const centralHeader = new Uint8Array(46 + item.rawName.byteLength);
        const cdView = new DataView(centralHeader.buffer);
        cdView.setUint32(0, 0x02014b50, true);
        cdView.setUint16(4, 20, true);
        cdView.setUint16(6, 20, true);
        cdView.setUint16(8, item.flags, true);
        cdView.setUint16(10, item.method, true);
        cdView.setUint16(12, item.dosTime, true);
        cdView.setUint16(14, item.dosDate, true);
        cdView.setUint32(16, item.entryCrc, true);
        cdView.setUint32(20, item.compressed.byteLength, true);
        cdView.setUint32(24, item.uncompressedSize, true);
        cdView.setUint16(28, item.rawName.byteLength, true);
        cdView.setUint16(30, 0, true);
        cdView.setUint16(32, 0, true);
        cdView.setUint16(34, 0, true);
        cdView.setUint16(36, item.internalAttrs, true);
        cdView.setUint32(38, item.externalAttrs, true);
        cdView.setUint32(42, localOffset, true);
        centralHeader.set(item.rawName, 46);

        centralChunks.push(centralHeader);
        centralSize += centralHeader.byteLength;

        if (controls.onProgress && (index + 1 === total || (index & 7) === 7)) {
            controls.onProgress(Math.round(((index + 1) / total) * 100));
        }
    }

    const eocd = new Uint8Array(22);
    const eocdView = new DataView(eocd.buffer);
    eocdView.setUint32(0, 0x06054b50, true);
    eocdView.setUint16(4, 0, true);
    eocdView.setUint16(6, 0, true);
    eocdView.setUint16(8, total, true);
    eocdView.setUint16(10, total, true);
    eocdView.setUint32(12, centralSize, true);
    eocdView.setUint32(16, offset, true);
    eocdView.setUint16(20, 0, true);

    for (const cdChunk of centralChunks) chunks.push(cdChunk);
    chunks.push(eocd);
    return {chunks, length: offset + centralSize + 22};
}

function buildEntryFromExisting(source: Uint8Array, existing: {entry: ParsedCentralEntry; dataStart: number}): PreparedEntryData {
    const entry = existing.entry;
    return {
        rawName: entry.rawName,
        flags: entry.flags & ~0x8,
        method: entry.method,
        dosTime: entry.dosTime,
        dosDate: entry.dosDate,
        entryCrc: entry.crc32,
        compressed: source.subarray(existing.dataStart, existing.dataStart + entry.compressedSize),
        uncompressedSize: entry.uncompressedSize,
        internalAttrs: entry.internalAttrs,
        externalAttrs: entry.externalAttrs,
    };
}

function buildEntryMeta(
    name: string,
    replacement: SpliceArchiveEntry,
    existing: {entry: ParsedCentralEntry; dataStart: number} | undefined,
    rawBytes: Uint8Array,
    compressed: Uint8Array,
): PreparedEntryData {
    return {
        rawName: existing ? existing.entry.rawName : UTF8_ENCODER.encode(name),
        flags: 0x800,
        method: replacement.compression === 'STORE' ? 0 : 8,
        dosTime: existing?.entry.dosTime ?? 0,
        dosDate: existing?.entry.dosDate ?? 0x0021,
        entryCrc: crc32(rawBytes),
        compressed,
        uncompressedSize: rawBytes.byteLength,
        internalAttrs: existing?.entry.internalAttrs ?? 0,
        externalAttrs: existing?.entry.externalAttrs ?? 0,
    };
}

function mergeSplicedChunks(spliced: {chunks: Uint8Array[]; length: number}): Uint8Array {
    const output = new Uint8Array(spliced.length);
    let cursor = 0;
    for (const chunk of spliced.chunks) {
        output.set(chunk, cursor);
        cursor += chunk.byteLength;
    }
    return output;
}

function spliceArchiveChunks(
    source: Uint8Array,
    replacements: ReadonlyMap<string, SpliceArchiveEntry>,
    options: SpliceDocumentArchiveOptions,
    controls: DocumentArchiveControls,
): {chunks: Uint8Array[]; length: number} | null {
    const plan = prepareSplicePlan(source, replacements, options, controls);
    if (!plan) return null;
    const level = options.compressionLevel ?? 3;
    const prepared: PreparedEntryData[] = [];
    for (const name of plan.orderedNames) {
        const replacement = replacements.get(name);
        const existing = plan.existingByName.get(name);
        if (replacement) {
            const rawBytes = typeof replacement.data === 'string' ? UTF8_ENCODER.encode(replacement.data) : replacement.data;
            const compressed = replacement.compression === 'STORE' ? rawBytes : deflateRaw(rawBytes, {level});
            prepared.push(buildEntryMeta(name, replacement, existing, rawBytes, compressed));
        } else {
            prepared.push(buildEntryFromExisting(source, existing!));
        }
    }
    return finalizeSplicedChunks(prepared, controls);
}

/** 原始 ZIP 中央目录零拷贝透传拼接：仅重压缩被修改的条目，未修改条目（含 DEFLATE/STORE 媒体）直接按字节切片透传。 */
export function spliceDocumentArchive(
    source: Uint8Array,
    replacements: ReadonlyMap<string, SpliceArchiveEntry>,
    options: SpliceDocumentArchiveOptions = {},
    controls: DocumentArchiveControls = {},
): Uint8Array | null {
    const spliced = spliceArchiveChunks(source, replacements, options, controls);
    return spliced ? mergeSplicedChunks(spliced) : null;
}

/** 异步原生 CompressionStream('deflate-raw') 拼接（无原生流时自动回退 pako），避免阻塞主线程且显著加速大 XML 导出。 */
export async function spliceDocumentArchiveAsync(
    source: Uint8Array,
    replacements: ReadonlyMap<string, SpliceArchiveEntry>,
    options: SpliceDocumentArchiveOptions = {},
    controls: DocumentArchiveControls = {},
): Promise<Uint8Array | null> {
    const plan = prepareSplicePlan(source, replacements, options, controls);
    if (!plan) return null;
    const level = options.compressionLevel ?? 3;
    const prepared = await Promise.all(plan.orderedNames.map(async (name) => {
        if (controls.signal?.aborted) throw controls.signal.reason;
        const replacement = replacements.get(name);
        const existing = plan.existingByName.get(name);
        if (!replacement) return buildEntryFromExisting(source, existing!);
        const rawBytes = typeof replacement.data === 'string' ? UTF8_ENCODER.encode(replacement.data) : replacement.data;
        const compressed = replacement.compression === 'STORE'
            ? rawBytes
            : await compressDeflateRawAsync(rawBytes, level, controls.signal);
        return buildEntryMeta(name, replacement, existing, rawBytes, compressed);
    }));
    return mergeSplicedChunks(finalizeSplicedChunks(prepared, controls));
}

/** 原始 ZIP 中央目录透传直接封装为 Blob，避免大文件打包结束时的连续内存合并。 */
export function spliceDocumentArchiveBlob(
    source: Uint8Array,
    replacements: ReadonlyMap<string, SpliceArchiveEntry>,
    options: SpliceDocumentArchiveOptions = {},
    controls: DocumentArchiveControls = {},
): Blob | null {
    const spliced = spliceArchiveChunks(source, replacements, options, controls);
    if (!spliced) return null;
    return new Blob(spliced.chunks as BlobPart[], {type: options.mimeType || 'application/zip'});
}

function collectArchiveChunks(
    zip: JSZip,
    options: Omit<JSZip.JSZipGeneratorOptions<'uint8array'>, 'type'>,
    controls: DocumentArchiveControls,
): Promise<{chunks: Uint8Array[]; length: number}> {
    if (controls.signal?.aborted) return Promise.reject(controls.signal.reason);
    return new Promise((resolve, reject) => {
        const stream = zip.generateInternalStream({ ...options, type: 'uint8array' });
        let chunks: Uint8Array[] = [];
        let length = 0;
        let finished = false;
        const cleanup = () => {
            chunks = [];
            controls.signal?.removeEventListener('abort', abort);
        };
        const fail = (error: unknown) => {
            if (finished) return;
            finished = true;
            stream.pause();
            cleanup();
            reject(error);
        };
        const abort = () => fail(controls.signal!.reason);
        stream.on('data', (chunk, metadata) => {
            if (finished) return;
            try {
                chunks.push(chunk);
                length += chunk.length;
                controls.onProgress?.(metadata.percent);
            } catch (error) {
                fail(error);
            }
        });
        stream.on('error', fail);
        stream.on('end', () => {
            if (finished) return;
            finished = true;
            const collected = chunks;
            cleanup();
            resolve({chunks: collected, length});
        });
        controls.signal?.addEventListener('abort', abort, {once: true});
        if (controls.signal?.aborted) abort();
        else stream.resume();
    });
}

export async function generateDocumentArchive(
    zip: JSZip,
    options: Omit<JSZip.JSZipGeneratorOptions<'uint8array'>, 'type'> = {},
    controls: DocumentArchiveControls = {},
): Promise<Uint8Array> {
    const {chunks, length} = await collectArchiveChunks(zip, options, controls);
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
    }
    return bytes;
}

/** 将归档流分块直接组装为 Blob，避免大文件打包结束时额外分配一份同等大小的连续 Uint8Array。 */
export async function generateDocumentArchiveBlob(
    zip: JSZip,
    options: Omit<JSZip.JSZipGeneratorOptions<'uint8array'>, 'type'> = {},
    controls: DocumentArchiveControls = {},
): Promise<Blob> {
    const {chunks} = await collectArchiveChunks(zip, options, controls);
    return new Blob(chunks as BlobPart[], {type: options.mimeType || 'application/zip'});
}
