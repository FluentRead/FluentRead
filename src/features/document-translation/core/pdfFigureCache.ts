/**
 * @file src/features/document-translation/core/pdfFigureCache.ts
 * 文件职责：提供 PDF 内嵌插图翻译的内容哈希缓存键生成、有界内存 LRU 与 IndexedDB 持久化存储，以及插图译文行不可变校订与个人校订/术语库升入构造器。
 * 主要内容：基于裁剪图像内容 SHA-256 摘要与源/目标语言、服务标识和术语版本生成抗碰撞缓存键；实现带容量与字节双重上限的内存 LRU 缓存和可优雅降级的 IndexedDB 持久化适配器；提供纯不可变 applyFigureLineCorrection 行级更新，以及 buildFigurePersonalCorrectionInput 与 buildFigureGlossaryEntryDraft 升入构造辅助函数。
 * 模块边界：纯领域与轻量存储适配模块，不访问 DOM、Canvas、PDF.js、OCR 运行时或翻译网络服务；IndexedDB 工厂支持依赖注入，无浏览器环境时自动降级为内存 LRU。
 */

import {sha256} from '@noble/hashes/sha2';
import {bytesToHex} from '@noble/hashes/utils';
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

export const PDF_FIGURE_CACHE_VERSION = 2;
export const PDF_FIGURE_CACHE_DEFAULT_MAX_ENTRIES = 64;
export const PDF_FIGURE_CACHE_DEFAULT_MAX_BYTES = 24 * 1024 * 1024;
export const PDF_FIGURE_CACHE_DB_NAME = 'fluentread-pdf-figure-cache';
export const PDF_FIGURE_CACHE_STORE_NAME = 'figures';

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

interface StoredIndexedDbRecord {
    key: string;
    value: PdfFigureCacheValue;
    updatedAt: number;
}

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

function isValidCacheValue(value: unknown): value is PdfFigureCacheValue {
    if (!value || typeof value !== 'object') return false;
    const candidate = value as Record<string, unknown>;
    return candidate.bytes instanceof Uint8Array
        && (candidate.format === 'png' || candidate.format === 'jpeg')
        && typeof candidate.width === 'number'
        && typeof candidate.height === 'number'
        && Array.isArray(candidate.lines)
        && typeof candidate.updatedAt === 'number';
}

/** 计算裁剪后插图内容的 SHA-256 十六进制摘要（兼容 Data URL 字符串与原始二进制字节）。 */
export function hashPdfFigureContent(imageData: string | Uint8Array): string {
    return bytesToHex(sha256(imageData));
}

/** 根据裁剪图内容哈希、源/目标语言、翻译服务、模型与术语库版本构造唯一且抗分隔符注入的缓存键。 */
export function buildPdfFigureCacheKey(input: PdfFigureCacheKeyInput): string {
    const contentHash = hashPdfFigureContent(input.imageData);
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
    return `pdf-fig-v${PDF_FIGURE_CACHE_VERSION}:${bytesToHex(sha256(composite))}`;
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

/** 创建带 L1 内存 LRU 与 L2 IndexedDB 持久化的有界插图缓存；浏览器无 IndexedDB 或读写失败时自动降级为内存缓存。 */
export function createPdfFigureIndexedDbCache(options: PdfFigureIndexedDbCacheOptions = {}): PdfFigureCacheStore {
    const maxEntries = normalizePositiveLimit(options.maxEntries, PDF_FIGURE_CACHE_DEFAULT_MAX_ENTRIES);
    const maxBytes = normalizePositiveLimit(options.maxBytes, PDF_FIGURE_CACHE_DEFAULT_MAX_BYTES);
    const dbName = options.dbName ?? PDF_FIGURE_CACHE_DB_NAME;
    const storeName = options.storeName ?? PDF_FIGURE_CACHE_STORE_NAME;
    const factory = options.indexedDB !== undefined
        ? options.indexedDB
        : (typeof globalThis.indexedDB !== 'undefined' ? globalThis.indexedDB : null);
    const memory = createPdfFigureMemoryCache({maxEntries, maxBytes});

    let dbPromise: Promise<IDBDatabase | null> | null = null;

    function openDb(): Promise<IDBDatabase | null> {
        if (!factory) return Promise.resolve(null);
        if (dbPromise) return dbPromise;
        dbPromise = new Promise<IDBDatabase | null>((resolve) => {
            try {
                const request = factory.open(dbName, PDF_FIGURE_CACHE_VERSION);
                request.onupgradeneeded = () => {
                    const db = request.result;
                    if (!db.objectStoreNames.contains(storeName)) {
                        db.createObjectStore(storeName, {keyPath: 'key'});
                    }
                };
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => resolve(null);
            } catch {
                resolve(null);
            }
        });
        return dbPromise;
    }

    async function pruneDb(db: IDBDatabase): Promise<void> {
        const tx = db.transaction(storeName, 'readwrite');
        const store = tx.objectStore(storeName);
        const all = await idbRequestPromise(store.getAll()) as StoredIndexedDbRecord[];
        all.sort((a, b) => b.updatedAt - a.updatedAt);
        let keptBytes = 0;
        for (let index = 0; index < all.length; index += 1) {
            const record = all[index];
            const byteLength = record.value?.bytes instanceof Uint8Array ? record.value.bytes.byteLength : 0;
            if (index >= maxEntries || keptBytes + byteLength > maxBytes) {
                store.delete(record.key);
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
                const tx = db.transaction(storeName, 'readonly');
                const record = await idbRequestPromise(tx.objectStore(storeName).get(key)) as StoredIndexedDbRecord | undefined;
                if (!record || !isValidCacheValue(record.value)) return undefined;
                const cloned = cloneCacheValue(record.value);
                await memory.set(key, cloned);
                return cloned;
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
                const tx = db.transaction(storeName, 'readwrite');
                tx.objectStore(storeName).put({
                    key,
                    value: cloned,
                    updatedAt: cloned.updatedAt,
                } satisfies StoredIndexedDbRecord);
                await idbTransactionComplete(tx);
                await pruneDb(db);
            } catch {
                // IndexedDB 配额或事务失败时保留内存缓存，不中断翻译。
            }
        },

        async delete(key: string): Promise<void> {
            await memory.delete(key);
            const db = await openDb();
            if (!db) return;
            try {
                const tx = db.transaction(storeName, 'readwrite');
                tx.objectStore(storeName).delete(key);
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
                const tx = db.transaction(storeName, 'readwrite');
                tx.objectStore(storeName).clear();
                await idbTransactionComplete(tx);
            } catch {
                // 静默忽略持久化清空异常。
            }
        },

        async size(): Promise<number> {
            const db = await openDb();
            if (!db) return memory.size();
            try {
                const tx = db.transaction(storeName, 'readonly');
                return await idbRequestPromise(tx.objectStore(storeName).count());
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
