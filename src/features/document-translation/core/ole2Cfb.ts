/**
 * @file src/features/document-translation/core/ole2Cfb.ts
 * 文件职责：实现纯 TypeScript 的 OLE2 复合文档二进制（MS-CFB v3/v4）只读解析器，为旧版 `.doc`、`.ppt`、`.xls` 提供安全的流读取能力。
 * 主要内容：校验 CFB 文件头与字节序，解析 DIFAT、FAT、Mini-FAT、Mini-Stream 与 128 字节目录项；内置扇区越界检查、链路环路检测与单流/总提取字节上限，并提供加密与 DRM/IRM 保护流识别。
 * 模块边界：无副作用纯二进制解析模块，不依赖 JSZip、DOM、网络或 Node Buffer；具体 Word/Excel/PowerPoint 流语义由上层 legacyDoc/legacyXls/legacyPpt 处理。
 */

export const OLE2_SIGNATURE = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

const ENDOFCHAIN = 0xfffffffe;
const FREESECT = 0xffffffff;
const MAXREGSECT = 0xfffffffa;
const MAX_DIRECTORY_ENTRIES = 65_536;
const DEFAULT_MAX_STREAM_BYTES = 128 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 256 * 1024 * 1024;

export type LegacyOfficeErrorCode = 'encrypted' | 'drm' | 'corrupted' | 'unsupported' | 'empty';

export class LegacyOfficeError extends Error {
    readonly code: LegacyOfficeErrorCode;

    constructor(code: LegacyOfficeErrorCode, message: string, options?: ErrorOptions) {
        super(message, options);
        this.name = 'LegacyOfficeError';
        this.code = code;
    }
}

export interface CfbDirectoryEntry {
    name: string;
    type: number;
    startSector: number;
    size: number;
}

export interface CfbParseOptions {
    maxStreamBytes?: number;
    maxTotalBytes?: number;
}

export interface CfbArchive {
    version: 3 | 4;
    sectorSize: number;
    entries: readonly CfbDirectoryEntry[];
    hasStream(name: string): boolean;
    getStream(name: string): Uint8Array | undefined;
}

export function isOle2Signature(bytes: Uint8Array): boolean {
    if (bytes.byteLength < OLE2_SIGNATURE.length) return false;
    for (let index = 0; index < OLE2_SIGNATURE.length; index += 1) {
        if (bytes[index] !== OLE2_SIGNATURE[index]) return false;
    }
    return true;
}

function corrupted(reason: string): LegacyOfficeError {
    return new LegacyOfficeError('corrupted', `旧版 Office 文件结构已损坏，无法安全解析（${reason}）`);
}

function readSectorRange(bytes: Uint8Array, offset: number, unitSize: number): Uint8Array {
    const end = Math.min(bytes.byteLength, offset + unitSize);
    return bytes.subarray(offset, end);
}

function collectFatChain(
    startSector: number,
    table: Uint32Array,
    maxUnits: number,
    maxSectors: number,
): number[] {
    const chain: number[] = [];
    const visited = new Set<number>();
    let sector = startSector;
    while (sector !== ENDOFCHAIN && sector !== FREESECT) {
        if (sector > MAXREGSECT || sector >= table.length || sector >= maxUnits) {
            throw corrupted('扇区索引无效');
        }
        if (visited.has(sector)) {
            throw corrupted('检测到扇区链路环路');
        }
        visited.add(sector);
        chain.push(sector);
        if (chain.length > maxSectors) {
            throw corrupted('扇区链超出文件上限');
        }
        sector = table[sector];
    }
    return chain;
}

function readChainedBytes(
    startSector: number,
    table: Uint32Array,
    unitSize: number,
    source: Uint8Array,
    baseOffset: number,
    expectedSize: number | undefined,
    maxStreamBytes: number,
): Uint8Array {
    if (expectedSize === 0 || startSector === ENDOFCHAIN || startSector === FREESECT) {
        return new Uint8Array(0);
    }
    const available = Math.max(0, source.byteLength - baseOffset);
    const maxUnits = Math.ceil(available / unitSize);
    const maxSectors = expectedSize !== undefined
        ? Math.ceil(expectedSize / unitSize)
        : Math.min(maxUnits, Math.ceil(maxStreamBytes / unitSize));
    const chain = collectFatChain(startSector, table, maxUnits, Math.max(1, maxSectors));
    const targetLength = expectedSize !== undefined
        ? Math.min(expectedSize, chain.length * unitSize)
        : chain.length * unitSize;
    if (targetLength > maxStreamBytes) {
        throw corrupted('单个复合流体积超过安全上限');
    }
    const output = new Uint8Array(targetLength);
    let written = 0;
    for (const sector of chain) {
        const slice = readSectorRange(source, baseOffset + sector * unitSize, unitSize);
        const take = Math.min(slice.byteLength, targetLength - written);
        output.set(slice.subarray(0, take), written);
        written += take;
    }
    return output.subarray(0, written);
}

function decodeDirectoryName(dirBytes: Uint8Array, entryOffset: number, nameByteLength: number): string {
    const clamped = Math.min(64, nameByteLength);
    if (clamped < 2) return '';
    const slice = dirBytes.subarray(entryOffset, entryOffset + clamped);
    const raw = new TextDecoder('utf-16le').decode(slice);
    const nulIndex = raw.indexOf('\u0000');
    return nulIndex >= 0 ? raw.slice(0, nulIndex) : raw;
}

export function parseOle2Cfb(bytes: Uint8Array, options: CfbParseOptions = {}): CfbArchive {
    const maxStreamBytes = options.maxStreamBytes ?? DEFAULT_MAX_STREAM_BYTES;
    const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
    if (bytes.byteLength < 512 || !isOle2Signature(bytes)) {
        throw corrupted('缺少 OLE2 文件头标识');
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const byteOrder = view.getUint16(0x1c, true);
    if (byteOrder !== 0xfffe) {
        throw corrupted('字节序标记无效');
    }
    const majorVersion = view.getUint16(0x1a, true);
    const sectorShift = view.getUint16(0x1e, true);
    const miniSectorShift = view.getUint16(0x20, true);
    if ((majorVersion !== 3 && majorVersion !== 4)
        || (majorVersion === 3 && sectorShift !== 9)
        || (majorVersion === 4 && sectorShift !== 12)
        || miniSectorShift < 1
        || miniSectorShift > sectorShift) {
        throw corrupted('版本或扇区尺寸参数无效');
    }

    const version = majorVersion as 3 | 4;
    const sectorSize = 1 << sectorShift;
    const miniSectorSize = 1 << miniSectorShift;
    if (bytes.byteLength < sectorSize) {
        throw corrupted('文件头长度不足');
    }

    const totalFileSectors = Math.ceil((bytes.byteLength - sectorSize) / sectorSize);
    const fatSectorCount = view.getUint32(0x2c, true);
    const firstDirSector = view.getUint32(0x30, true);
    const miniStreamCutoff = view.getUint32(0x38, true);
    const firstMiniFatSector = view.getUint32(0x3c, true);
    const miniFatSectorCount = view.getUint32(0x40, true);
    const firstDifatSector = view.getUint32(0x44, true);
    const difatSectorCount = view.getUint32(0x48, true);

    const fatSectors: number[] = [];
    const seenFatSectors = new Set<number>();
    const pushFatSector = (sector: number) => {
        if (sector === FREESECT || sector === ENDOFCHAIN) return;
        if (sector >= totalFileSectors || seenFatSectors.has(sector) || (fatSectors.length + 1) * sectorSize > maxStreamBytes) {
            throw corrupted('FAT 扇区索引无效或重复');
        }
        seenFatSectors.add(sector);
        fatSectors.push(sector);
    };
    for (let index = 0; index < 109; index += 1) {
        pushFatSector(view.getUint32(0x4c + index * 4, true));
    }

    const visitedDifat = new Set<number>();
    const entriesPerDifatSector = (sectorSize >>> 2) - 1;
    let difatSector = firstDifatSector;
    let difatRemaining = difatSectorCount;
    while (difatRemaining > 0 && difatSector !== ENDOFCHAIN && difatSector !== FREESECT) {
        if (difatSector >= totalFileSectors || visitedDifat.has(difatSector)) {
            throw corrupted('DIFAT 链路损坏');
        }
        visitedDifat.add(difatSector);
        const offset = (difatSector + 1) * sectorSize;
        if (offset + sectorSize > bytes.byteLength) throw corrupted('DIFAT 扇区越界');
        for (let index = 0; index < entriesPerDifatSector; index += 1) {
            pushFatSector(view.getUint32(offset + index * 4, true));
        }
        difatSector = view.getUint32(offset + entriesPerDifatSector * 4, true);
        difatRemaining -= 1;
    }

    const effectiveFatSectors = fatSectorCount > 0 ? fatSectors.slice(0, fatSectorCount) : fatSectors;
    if (effectiveFatSectors.length === 0) {
        throw corrupted('缺少 FAT 分配表');
    }

    const intsPerSector = sectorSize >>> 2;
    const fat = new Uint32Array(effectiveFatSectors.length * intsPerSector);
    for (let index = 0; index < effectiveFatSectors.length; index += 1) {
        const offset = (effectiveFatSectors[index] + 1) * sectorSize;
        const slice = readSectorRange(bytes, offset, sectorSize);
        const sliceView = new DataView(slice.buffer, slice.byteOffset, slice.byteLength);
        const count = slice.byteLength >>> 2;
        for (let slot = 0; slot < count; slot += 1) {
            fat[index * intsPerSector + slot] = sliceView.getUint32(slot * 4, true);
        }
    }

    const dirBytes = readChainedBytes(firstDirSector, fat, sectorSize, bytes, sectorSize, undefined, maxStreamBytes);
    const dirView = new DataView(dirBytes.buffer, dirBytes.byteOffset, dirBytes.byteLength);
    const entryCount = Math.min(MAX_DIRECTORY_ENTRIES, Math.floor(dirBytes.byteLength / 128));
    const entries: CfbDirectoryEntry[] = [];
    let rootEntry: CfbDirectoryEntry | undefined;

    for (let index = 0; index < entryCount; index += 1) {
        const off = index * 128;
        const type = dirBytes[off + 0x42];
        if (type === 0) continue;
        const nameLen = dirView.getUint16(off + 0x40, true);
        const name = decodeDirectoryName(dirBytes, off, nameLen);
        const startSector = dirView.getUint32(off + 0x74, true);
        const sizeLow = dirView.getUint32(off + 0x78, true);
        const sizeHigh = version === 4 ? dirView.getUint32(off + 0x7c, true) : 0;
        const size = sizeHigh * 0x100000000 + sizeLow;
        const entry: CfbDirectoryEntry = {name, type, startSector, size};
        entries.push(entry);
        if (type === 5 && !rootEntry) rootEntry = entry;
    }

    const streamByLowerName = new Map<string, CfbDirectoryEntry>();
    for (const entry of entries) {
        if (entry.type === 2 && !streamByLowerName.has(entry.name.toLowerCase())) {
            streamByLowerName.set(entry.name.toLowerCase(), entry);
        }
    }

    let miniFat: Uint32Array | undefined;
    let miniStream: Uint8Array | undefined;
    const streamCache = new Map<string, Uint8Array>();
    let totalExtractedBytes = 0;

    const ensureMiniStorage = (): {miniFat: Uint32Array; miniStream: Uint8Array} => {
        if (miniFat && miniStream) return {miniFat, miniStream};
        if (!rootEntry || rootEntry.size === 0 || firstMiniFatSector === ENDOFCHAIN || firstMiniFatSector === FREESECT) {
            throw corrupted('缺少 Mini-Stream 存储区');
        }
        const miniFatExpected = miniFatSectorCount > 0 ? miniFatSectorCount * sectorSize : undefined;
        const miniFatBytes = readChainedBytes(firstMiniFatSector, fat, sectorSize, bytes, sectorSize, miniFatExpected, maxStreamBytes);
        const miniFatView = new DataView(miniFatBytes.buffer, miniFatBytes.byteOffset, miniFatBytes.byteLength);
        const count = miniFatBytes.byteLength >>> 2;
        miniFat = new Uint32Array(count);
        for (let index = 0; index < count; index += 1) {
            miniFat[index] = miniFatView.getUint32(index * 4, true);
        }
        miniStream = readChainedBytes(rootEntry.startSector, fat, sectorSize, bytes, sectorSize, rootEntry.size, maxStreamBytes);
        return {miniFat, miniStream};
    };

    return {
        version,
        sectorSize,
        entries,
        hasStream(name: string): boolean {
            return streamByLowerName.has(name.toLowerCase());
        },
        getStream(name: string): Uint8Array | undefined {
            const key = name.toLowerCase();
            const cached = streamCache.get(key);
            if (cached) return cached;
            const entry = streamByLowerName.get(key);
            if (!entry) return undefined;
            if (!Number.isSafeInteger(entry.size) || entry.size > maxStreamBytes) {
                throw corrupted(`流 ${entry.name} 体积超出安全上限`);
            }
            if (totalExtractedBytes + entry.size > maxTotalBytes) {
                throw corrupted('复合文档累计读取字节超出安全上限');
            }
            const data = entry.size > 0 && entry.size < miniStreamCutoff
                ? (() => {
                    const storage = ensureMiniStorage();
                    return readChainedBytes(entry.startSector, storage.miniFat, miniSectorSize, storage.miniStream, 0, entry.size, maxStreamBytes);
                })()
                : readChainedBytes(entry.startSector, fat, sectorSize, bytes, sectorSize, entry.size, maxStreamBytes);
            totalExtractedBytes += data.byteLength;
            streamCache.set(key, data);
            return data;
        },
    };
}

/** 识别复合文档级的加密包（含加密 OOXML / EncryptedSummary）与 DRM/IRM 权限保护。 */
export function detectOle2Protection(archive: CfbArchive): 'encrypted' | 'drm' | null {
    for (const entry of archive.entries) {
        if (/(?:dataspaces|drmcontent|drmencrypted)/iu.test(entry.name)) return 'drm';
    }
    if ((archive.hasStream('EncryptionInfo') && archive.hasStream('EncryptedPackage'))
        || archive.hasStream('EncryptedSummary')) {
        return 'encrypted';
    }
    return null;
}

export function createEncryptedOfficeError(): LegacyOfficeError {
    return new LegacyOfficeError('encrypted', '该文档受密码保护，请先在 Office 中解除密码后再导入翻译');
}

export function createDrmOfficeError(): LegacyOfficeError {
    return new LegacyOfficeError('drm', '该文档受权限保护（DRM/IRM），无法直接读取内容');
}
