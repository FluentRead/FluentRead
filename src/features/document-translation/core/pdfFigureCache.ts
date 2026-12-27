/**
 * @file src/features/document-translation/core/pdfFigureCache.ts
 * 文件职责：提供 PDF 内嵌插图翻译的内容哈希缓存键生成、有界内存 LRU 与 IndexedDB 持久化存储，以及插图译文行不可变校订与个人校订/术语库升入构造器。
 * 主要内容：基于裁剪图像内容 SHA-256 摘要与源/目标语言、服务标识和术语版本生成抗碰撞缓存键；实现带容量与字节双重上限的内存 LRU 缓存和可优雅降级的 IndexedDB 持久化适配器；提供纯不可变 applyFigureLineCorrection 行级更新，以及 buildFigurePersonalCorrectionInput 与 buildFigureGlossaryEntryDraft 升入构造辅助函数。
 * 模块边界：纯领域与轻量存储适配模块，不访问 DOM、Canvas、PDF.js、OCR 运行时或翻译网络服务；IndexedDB 工厂支持依赖注入，无浏览器环境时自动降级为内存 LRU。
 */

import {
    cleanGlossaryText,
    GLOSSARY_LIMITS,
    normalizeGlossaryLanguage,
} from '@/src/core/glossary';
import {
    validateCorrectionInput,
    type PersonalCorrectionInput,
    type PersonalCorrectionScope,
} from '@/src/core/personal-corrections/public';
import type {PdfTranslatedFigureImage, PdfTranslatedFigureLine} from './pdfFigureImages';

export const PDF_FIGURE_CACHE_VERSION = 3;
export const PDF_FIGURE_CACHE_DEFAULT_MAX_ENTRIES = 64;
export const PDF_FIGURE_CACHE_DEFAULT_MAX_BYTES = 24 * 1024 * 1024;
export const PDF_FIGURE_CACHE_DB_NAME = 'fluentread-pdf-figure-cache';
export const PDF_FIGURE_CACHE_STORE_NAME = 'figures';
export const PDF_FIGURE_CACHE_META_STORE_NAME = 'figureMeta';
export const PDF_FIGURE_CACHE_BLOB_STORE_NAME = 'figureBlobs';

export interface PdfFigureCacheKeyInput {
    imageData: string | Uint8Array;
    sourceLanguage: string;
    targetLanguage: string;
    serviceId?: string;
    modelId?: string;
    glossaryRevision?: string;
}

export interface PdfFigureCacheValue {
    bytes: Uint8Array;
    format: 'png' | 'jpeg';
    width: number;
    height: number;
    lines: PdfTranslatedFigureLine[];
    unchanged?: boolean;
    updatedAt: number;
}

export interface PdfFigureCacheStore {
    get(key: string): Promise<PdfFigureCacheValue | undefined>;
    set(key: string, value: PdfFigureCacheValue): Promise<void>;
    delete(key: string): Promise<void>;
    clear(): Promise<void>;
    size(): Promise<number>;
}

export interface PdfFigureMemoryCacheOptions {
    maxEntries?: number;
    maxBytes?: number;
}

export interface PdfFigureIndexedDbCacheOptions extends PdfFigureMemoryCacheOptions {
    dbName?: string;
    storeName?: string;
    metaStoreName?: string;
    blobStoreName?: string;
    indexedDB?: IDBFactory | null;
}

export interface PdfFigurePromotionInput {
    sourceText: string;
    translatedText: string;
    pageNumber: number;
    regionId: string;
    fileName: string;
    materialId: string;
    sourceLanguage: string;
    targetLanguage: string;
    scope?: PersonalCorrectionScope;
}

export interface PdfFigureGlossaryCandidate {
    source: string;
    target: string;
    sourceLanguage: string;
    targetLanguage: string;
    caseSensitive: boolean;
}

interface StoredFigureMetaRecord {
    key: string;
    format: 'png' | 'jpeg';
    width: number;
    height: number;
    lines: PdfTranslatedFigureLine[];
    unchanged?: boolean;
    byteLength: number;
    updatedAt: number;
}

interface StoredFigureBlobRecord {
    key: string;
    bytes: Uint8Array;
}

const textEncoder = new TextEncoder();

function normalizePositiveLimit(value: number | undefined, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 1
        ? Math.floor(value)
        : fallback;
}

function cloneLine(line: PdfTranslatedFigureLine): PdfTranslatedFigureLine {
    return {
        sourceText: line.sourceText,
        translatedText: line.translatedText,
        bbox: {...line.bbox},
        ...(line.skipped ? {skipped: true} : {}),
        ...(line.sourceBoxes?.length ? {sourceBoxes: line.sourceBoxes.map(box => ({...box}))} : {}),
        ...(typeof line.fontSize === 'number' && Number.isFinite(line.fontSize) ? {fontSize: line.fontSize} : {}),
        ...(line.textAlign ? {textAlign: line.textAlign} : {}),
        ...(line.vertical ? {vertical: true} : {}),
        ...(line.quarterTurn ? {quarterTurn: line.quarterTurn} : {}),
    };
}

function cloneCacheValue(value: PdfFigureCacheValue): PdfFigureCacheValue {
    return {
        bytes: new Uint8Array(value.bytes),
        format: value.format,
        width: value.width,
        height: value.height,
        lines: value.lines.map(cloneLine),
        ...(value.unchanged ? {unchanged: true} : {}),
        updatedAt: value.updatedAt,
    };
}

function isValidMetaRecord(value: unknown): value is StoredFigureMetaRecord {
    if (!value || typeof value !== 'object') return false;
    const candidate = value as Record<string, unknown>;
    return (candidate.format === 'png' || candidate.format === 'jpeg')
        && typeof candidate.width === 'number'
        && typeof candidate.height === 'number'
        && Array.isArray(candidate.lines)
        && typeof candidate.byteLength === 'number'
        && typeof candidate.updatedAt === 'number';
}

function bytesToHexLower(buffer: ArrayBuffer): string {
    const view = new Uint8Array(buffer);
    let hex = '';
    for (let index = 0; index < view.length; index += 1) {
        hex += view[index].toString(16).padStart(2, '0');
    }
    return hex;
}

function decodeImageDataBytes(imageData: string | Uint8Array): Uint8Array {
    if (imageData instanceof Uint8Array) return imageData;
    const commaIndex = imageData.indexOf(',');
    if (imageData.startsWith('data:') && commaIndex > 0) {
        const header = imageData.slice(0, commaIndex);
        if (header.includes(';base64')) {
            const binary = atob(imageData.slice(commaIndex + 1));
            const out = new Uint8Array(binary.length);
            for (let index = 0; index < binary.length; index += 1) {
                out[index] = binary.charCodeAt(index);
            }
            return out;
        }
    }
    return textEncoder.encode(imageData);
}

async function sha256HexAsync(bytes: Uint8Array): Promise<string> {
    const input = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
        ? bytes.buffer as ArrayBuffer
        : bytes.slice().buffer as ArrayBuffer;
    const digest = await globalThis.crypto.subtle.digest('SHA-256', input);
    return bytesToHexLower(digest);
}

/** 使用异步 WebCrypto SHA-256 计算裁剪后插图原始字节摘要（Base64 Data URL 会先还原为原始 PNG/图像字节）。 */
export async function hashPdfFigureContent(imageData: string | Uint8Array): Promise<string> {
    return sha256HexAsync(decodeImageDataBytes(imageData));
}

/** 根据裁剪图原始字节哈希、源/目标语言、翻译服务、模型与术语库版本构造唯一且抗分隔符注入的缓存键。 */
export async function buildPdfFigureCacheKey(input: PdfFigureCacheKeyInput): Promise<string> {
    const contentHash = await hashPdfFigureContent(input.imageData);
    const sourceLanguage = input.sourceLanguage.trim().toLowerCase() || 'auto';
    const targetLanguage = input.targetLanguage.trim().toLowerCase();
    const serviceId = (input.serviceId ?? '').trim().toLowerCase() || 'default';
    const modelId = (input.modelId ?? '').trim().toLowerCase();
    const glossaryRevision = (input.glossaryRevision ?? '').trim();
    const composite = JSON.stringify([
        PDF_FIGURE_CACHE_VERSION,
        contentHash,
        sourceLanguage,
        targetLanguage,
        serviceId,
        modelId,
        glossaryRevision,
    ]);
    const compositeHash = await sha256HexAsync(textEncoder.encode(composite));
    return `pdf-fig-v${PDF_FIGURE_CACHE_VERSION}:${compositeHash}`;
}

/** 创建带条数与字节数双重有界淘汰策略的内存 LRU 插图译图缓存。 */
export function createPdfFigureMemoryCache(options: PdfFigureMemoryCacheOptions = {}): PdfFigureCacheStore {
    const maxEntries = normalizePositiveLimit(options.maxEntries, PDF_FIGURE_CACHE_DEFAULT_MAX_ENTRIES);
    const maxBytes = normalizePositiveLimit(options.maxBytes, PDF_FIGURE_CACHE_DEFAULT_MAX_BYTES);
    const entries = new Map<string, PdfFigureCacheValue>();
    let totalBytes = 0;

    return {
        async get(key: string): Promise<PdfFigureCacheValue | undefined> {
            const hit = entries.get(key);
            if (!hit) return undefined;
            entries.delete(key);
            entries.set(key, hit);
            return cloneCacheValue(hit);
        },

        async set(key: string, value: PdfFigureCacheValue): Promise<void> {
            const existing = entries.get(key);
            if (existing) {
                totalBytes -= existing.bytes.byteLength;
                entries.delete(key);
            }
            const cloned = cloneCacheValue(value);
            if (cloned.bytes.byteLength > maxBytes) return;
            entries.set(key, cloned);
            totalBytes += cloned.bytes.byteLength;
            while (entries.size > maxEntries || totalBytes > maxBytes) {
                const oldestKey = entries.keys().next().value as string;
                const oldest = entries.get(oldestKey)!;
                entries.delete(oldestKey);
                totalBytes -= oldest.bytes.byteLength;
            }
        },

        async delete(key: string): Promise<void> {
            const existing = entries.get(key);
            if (!existing) return;
            totalBytes -= existing.bytes.byteLength;
            entries.delete(key);
        },

        async clear(): Promise<void> {
            entries.clear();
            totalBytes = 0;
        },

        async size(): Promise<number> {
            return entries.size;
        },
    };
}

function idbRequestPromise<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
    });
}

function idbTransactionComplete(transaction: IDBTransaction): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB transaction failed'));
        transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB transaction aborted'));
    });
}

/** 创建带 L1 内存 LRU 与 L2 拆分存储（figureMeta + figureBlobs）IndexedDB 的有界插图缓存；淘汰仅扫描轻量元数据，避免读取 24 MB 二进制图像。 */
export function createPdfFigureIndexedDbCache(options: PdfFigureIndexedDbCacheOptions = {}): PdfFigureCacheStore {
    const maxEntries = normalizePositiveLimit(options.maxEntries, PDF_FIGURE_CACHE_DEFAULT_MAX_ENTRIES);
    const maxBytes = normalizePositiveLimit(options.maxBytes, PDF_FIGURE_CACHE_DEFAULT_MAX_BYTES);
    const dbName = options.dbName ?? PDF_FIGURE_CACHE_DB_NAME;
    const metaStoreName = options.metaStoreName ?? PDF_FIGURE_CACHE_META_STORE_NAME;
    const blobStoreName = options.blobStoreName ?? PDF_FIGURE_CACHE_BLOB_STORE_NAME;
    const factory = options.indexedDB !== undefined
        ? options.indexedDB
        : (typeof globalThis.indexedDB !== 'undefined' ? globalThis.indexedDB : null);
    const memory = createPdfFigureMemoryCache({maxEntries, maxBytes});

    let dbPromise: Promise<IDBDatabase | null> | null = null;
    let pruneTail: Promise<void> = Promise.resolve();

    function openDb(): Promise<IDBDatabase | null> {
        if (!factory) return Promise.resolve(null);
        if (dbPromise) return dbPromise;
        let settled = false;
        let failed = false;
        let pending: Promise<IDBDatabase | null> | undefined;
        pending = new Promise<IDBDatabase | null>((resolve) => {
            const fail = () => {
                if (settled) return;
                settled = true;
                failed = true;
                if (pending && dbPromise === pending) dbPromise = null;
                resolve(null);
            };
            try {
                const request = factory.open(dbName, PDF_FIGURE_CACHE_VERSION);
                request.onupgradeneeded = () => {
                    const db = request.result;
                    if (
                        db.objectStoreNames.contains(PDF_FIGURE_CACHE_STORE_NAME)
                        && metaStoreName !== PDF_FIGURE_CACHE_STORE_NAME
                        && blobStoreName !== PDF_FIGURE_CACHE_STORE_NAME
                    ) {
                        db.deleteObjectStore(PDF_FIGURE_CACHE_STORE_NAME);
                    }
                    if (!db.objectStoreNames.contains(metaStoreName)) {
                        db.createObjectStore(metaStoreName, {keyPath: 'key'});
                    }
                    if (!db.objectStoreNames.contains(blobStoreName)) {
                        db.createObjectStore(blobStoreName, {keyPath: 'key'});
                    }
                };
                request.onsuccess = () => {
                    const db = request.result;
                    if (settled) {
                        db.close();
                        return;
                    }
                    settled = true;
                    db.onversionchange = () => {
                        db.close();
                        if (dbPromise === pending) dbPromise = null;
                    };
                    resolve(db);
                };
                request.onerror = fail;
                request.onblocked = fail;
            } catch {
                fail();
            }
        });
        if (!failed) dbPromise = pending;
        return pending;
    }

    function schedulePrune(db: IDBDatabase): Promise<void> {
        const next = pruneTail.then(() => pruneDb(db));
        pruneTail = next.catch(() => undefined);
        return next;
    }

    async function pruneDb(db: IDBDatabase): Promise<void> {
        const tx = db.transaction([metaStoreName, blobStoreName], 'readwrite');
        const metaStore = tx.objectStore(metaStoreName);
        const blobStore = tx.objectStore(blobStoreName);
        const allMeta = await idbRequestPromise(metaStore.getAll()) as StoredFigureMetaRecord[];
        allMeta.sort((a, b) => (b.updatedAt ?? -Infinity) - (a.updatedAt ?? -Infinity));
        let keptBytes = 0;
        for (let index = 0; index < allMeta.length; index += 1) {
            const meta = allMeta[index];
            const byteLength = Number.isFinite(meta.byteLength) && meta.byteLength >= 0 ? meta.byteLength : 0;
            if (index >= maxEntries || keptBytes + byteLength > maxBytes) {
                metaStore.delete(meta.key);
                blobStore.delete(meta.key);
            } else {
                keptBytes += byteLength;
            }
        }
        await idbTransactionComplete(tx);
    }

    return {
        async get(key: string): Promise<PdfFigureCacheValue | undefined> {
            const hit = await memory.get(key);
            if (hit) return hit;
            const db = await openDb();
            if (!db) return undefined;
            try {
                const tx = db.transaction([metaStoreName, blobStoreName], 'readonly');
                const [meta, blob] = await Promise.all([
                    idbRequestPromise(tx.objectStore(metaStoreName).get(key)) as Promise<StoredFigureMetaRecord | undefined>,
                    idbRequestPromise(tx.objectStore(blobStoreName).get(key)) as Promise<StoredFigureBlobRecord | undefined>,
                ]);
                if (!meta || !isValidMetaRecord(meta) || !blob || !(blob.bytes instanceof Uint8Array)) return undefined;
                const value = cloneCacheValue({
                    bytes: blob.bytes,
                    format: meta.format,
                    width: meta.width,
                    height: meta.height,
                    lines: meta.lines,
                    ...(meta.unchanged ? {unchanged: true} : {}),
                    updatedAt: meta.updatedAt,
                });
                await memory.set(key, value);
                return value;
            } catch {
                return undefined;
            }
        },

        async set(key: string, value: PdfFigureCacheValue): Promise<void> {
            await memory.set(key, value);
            if (value.bytes.byteLength > maxBytes) return;
            const db = await openDb();
            if (!db) return;
            try {
                const cloned = cloneCacheValue(value);
                const tx = db.transaction([metaStoreName, blobStoreName], 'readwrite');
                const metaRecord: StoredFigureMetaRecord = {
                    key,
                    format: cloned.format,
                    width: cloned.width,
                    height: cloned.height,
                    lines: cloned.lines,
                    ...(cloned.unchanged ? {unchanged: true} : {}),
                    byteLength: cloned.bytes.byteLength,
                    updatedAt: cloned.updatedAt,
                };
                const blobRecord: StoredFigureBlobRecord = {
                    key,
                    bytes: cloned.bytes,
                };
                tx.objectStore(metaStoreName).put(metaRecord);
                tx.objectStore(blobStoreName).put(blobRecord);
                await idbTransactionComplete(tx);
                await schedulePrune(db);
            } catch {
                // IndexedDB 配额或事务失败时保留内存缓存，不中断翻译。
            }
        },

        async delete(key: string): Promise<void> {
            await memory.delete(key);
            const db = await openDb();
            if (!db) return;
            try {
                const tx = db.transaction([metaStoreName, blobStoreName], 'readwrite');
                tx.objectStore(metaStoreName).delete(key);
                tx.objectStore(blobStoreName).delete(key);
                await idbTransactionComplete(tx);
            } catch {
                // 静默忽略持久化删除异常。
            }
        },

        async clear(): Promise<void> {
            await memory.clear();
            const db = await openDb();
            if (!db) return;
            try {
                const tx = db.transaction([metaStoreName, blobStoreName], 'readwrite');
                tx.objectStore(metaStoreName).clear();
                tx.objectStore(blobStoreName).clear();
                await idbTransactionComplete(tx);
            } catch {
                // 静默忽略持久化清空异常。
            }
        },

        async size(): Promise<number> {
            const db = await openDb();
            if (!db) return memory.size();
            try {
                const tx = db.transaction(metaStoreName, 'readonly');
                return await idbRequestPromise(tx.objectStore(metaStoreName).count());
            } catch {
                return memory.size();
            }
        },
    };
}

/** 不可变更新插图指定译文行的校订文本；索引越界、文本空白或与现有译文相同时原样返回原对象。 */
export function applyFigureLineCorrection(
    figure: PdfTranslatedFigureImage,
    lineIndex: number,
    nextText: string,
): PdfTranslatedFigureImage {
    if (!Number.isInteger(lineIndex) || lineIndex < 0 || lineIndex >= figure.lines.length) {
        return figure;
    }
    const normalized = nextText.replace(/\s+/gu, ' ').trim();
    if (!normalized) return figure;
    const current = figure.lines[lineIndex];
    if (current.translatedText === normalized && !current.skipped) {
        return figure;
    }
    const lines = figure.lines.map((line, index) => {
        if (index !== lineIndex) return cloneLine(line);
        const updated = cloneLine(line);
        delete updated.skipped;
        updated.translatedText = normalized;
        return updated;
    });
    return {
        key: figure.key,
        pageNumber: figure.pageNumber,
        regionId: figure.regionId,
        rect: {...figure.rect},
        bytes: new Uint8Array(figure.bytes),
        format: figure.format,
        width: figure.width,
        height: figure.height,
        lines,
    };
}

/** 为 PDF 插图校订行构造通过严格边界校验的个人校订记忆输入载荷。 */
export function buildFigurePersonalCorrectionInput(input: PdfFigurePromotionInput): PersonalCorrectionInput {
    const fileLabel = (input.fileName.trim() || 'PDF').slice(0, 80);
    const scope: PersonalCorrectionScope = input.scope ?? {
        kind: 'material',
        id: input.materialId,
        label: fileLabel,
    };
    const context = [input.fileName.trim(), `P${input.pageNumber}`, input.regionId.trim()]
        .filter(Boolean)
        .join(' · ')
        .slice(0, 512);
    return validateCorrectionInput({
        scope,
        source: input.sourceText.trim(),
        translation: input.translatedText.trim(),
        sourceLanguage: input.sourceLanguage.trim() || 'auto',
        targetLanguage: input.targetLanguage.trim(),
        context,
    });
}

/** 为 PDF 插图校订行构造可一键升入个人术语库的规范化术语草稿；原文非法或超长时返回 null。 */
export function buildFigureGlossaryEntryDraft(input: {
    sourceText: string;
    translatedText: string;
    sourceLanguage?: string;
    targetLanguage?: string;
    caseSensitive?: boolean;
}): PdfFigureGlossaryCandidate | null {
    const source = cleanGlossaryText(input.sourceText);
    const target = cleanGlossaryText(input.translatedText);
    if (!source || Array.from(source).length > GLOSSARY_LIMITS.termLength || Array.from(target).length > GLOSSARY_LIMITS.termLength) {
        return null;
    }
    return {
        source,
        target,
        sourceLanguage: normalizeGlossaryLanguage(input.sourceLanguage),
        targetLanguage: normalizeGlossaryLanguage(input.targetLanguage),
        caseSensitive: input.caseSensitive === true,
    };
}
