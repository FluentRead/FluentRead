/**
 * @file src/features/image-translation/runtime/content/persistentRenderCache.ts
 * 文件职责：为图片翻译内容脚本提供基于 IndexedDB 的 L3 持久化 LRU 渲染计划缓存，在页面刷新与重开标签页后复用紧凑的 ImageRenderPlan 数据。
 * 主要内容：导出数据库与容量/TTL 常量、语义缓存键构建函数 buildPersistentRenderCacheKey、体积估算函数 estimatePersistentRenderPlanBytes、可注入依赖的工厂函数 createPersistentRenderCache 与共享单例 persistentRenderCache，支持过期清理、50 MiB LRU 淘汰与无异常降级。
 * 模块边界：仅依赖 sceneIr 与 shared/image 的纯类型契约，不导入 ONNX、Canvas、配置存储或 runtime* 子模块；当 IndexedDB 不可用、访问抛错或超出配额时静默返回未命中或 false，绝不中断网页图片翻译主流程。
 */
import type {ImageRenderPlan} from '../../core/sceneIr';
import type {OcrLine} from '@/src/shared/image/types';

export const PERSISTENT_RENDER_CACHE_DB_NAME = 'fr-image-render-cache-v1';
export const PERSISTENT_RENDER_CACHE_STORE_NAME = 'render-plans';
export const PERSISTENT_RENDER_CACHE_DB_VERSION = 1;
export const PERSISTENT_RENDER_CACHE_MAX_BYTES = 50 * 1024 * 1024;
export const PERSISTENT_RENDER_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const PERSISTENT_RENDER_CACHE_SCHEMA_VERSION = 1;

const LAST_ACCESSED_INDEX = 'lastAccessedAt';
const VALID_RENDER_MODES = new Set<ImageRenderPlan['mode']>(['vector-overlay', 'dirty-patches', 'full-bitmap']);

export interface PersistentRenderCacheKeyInput {
    /** 规范化后的图片 URL 或内容哈希（如 canonicalImageCacheKey 结果或 sha256 摘要）。 */
    readonly sourceKey: string;
    readonly sourceLang: string;
    readonly targetLang: string;
    readonly service: string;
    readonly model: string;
    readonly glossaryRevision: string;
    readonly schemaVersion?: number;
}

export interface PersistentRenderPlanLine extends OcrLine {
    readonly backgroundColor: string;
    readonly sourceText?: string;
    readonly renderSkipped?: true;
    readonly numericUncertain?: true;
    readonly translationFailed?: true;
}

export interface PersistentRenderPlanPayload {
    readonly renderPlan: ImageRenderPlan;
    readonly lines: readonly PersistentRenderPlanLine[];
    readonly imageUnchanged: boolean;
    readonly unchangedReason?: 'same-target-language';
    readonly retryWhenSegmentationReady?: true;
}

export interface PersistentRenderPlanRecord {
    readonly key: string;
    readonly payload: PersistentRenderPlanPayload;
    readonly bytes: number;
    readonly lastAccessedAt: number;
    readonly expiresAt: number;
}

export interface PersistentRenderCacheOptions {
    readonly indexedDB?: IDBFactory | null;
    readonly dbName?: string;
    readonly storeName?: string;
    readonly maxBytes?: number;
    readonly ttlMs?: number;
    readonly now?: () => number;
}

export interface PersistentRenderCache {
    get(key: string): Promise<PersistentRenderPlanPayload | undefined>;
    put(key: string, payload: PersistentRenderPlanPayload): Promise<boolean>;
    delete(key: string): Promise<boolean>;
    clear(): Promise<boolean>;
}

/** 生成跨刷新与跨标签页稳定的持久化缓存键，显式排除标签页级 configurationRevision。 */
export function buildPersistentRenderCacheKey(input: PersistentRenderCacheKeyInput): string {
    return JSON.stringify([
        input.schemaVersion ?? PERSISTENT_RENDER_CACHE_SCHEMA_VERSION,
        input.sourceKey.trim(),
        input.sourceLang.trim(),
        input.targetLang.trim(),
        input.service.trim(),
        input.model.trim(),
        input.glossaryRevision.trim(),
    ]);
}

/** 估算紧凑渲染计划及其文本行的序列化字节占用，供 L1/L3 共享配额统计。 */
export function estimatePersistentRenderPlanBytes(payload: PersistentRenderPlanPayload): number {
    const {renderPlan, lines} = payload;
    let bytes = 256 + renderPlan.vectorErases.length * 64 + renderPlan.highlightErases.length * 80;
    for (const patch of renderPlan.texturePatches) bytes += patch.dataBase64.length * 2 + 128;
    for (const block of renderPlan.textBlocks) {
        bytes += (block.text.length + block.color.length + (block.backgroundColor?.length ?? 0) + (block.strokeColor?.length ?? 0)) * 2 + 160;
    }
    for (const line of lines) bytes += (line.text.length + (line.sourceText?.length ?? 0)) * 2 + 128;
    return bytes;
}

function isValidRenderPlan(value: unknown): value is ImageRenderPlan {
    if (!value || typeof value !== 'object') return false;
    const plan = value as Record<string, unknown>;
    return typeof plan.width === 'number'
        && typeof plan.height === 'number'
        && typeof plan.isOpaquePage === 'boolean'
        && VALID_RENDER_MODES.has(plan.mode as ImageRenderPlan['mode'])
        && Array.isArray(plan.vectorErases)
        && Array.isArray(plan.highlightErases)
        && Array.isArray(plan.texturePatches)
        && Array.isArray(plan.textBlocks);
}

function isValidPayload(value: unknown): value is PersistentRenderPlanPayload {
    if (!value || typeof value !== 'object') return false;
    const payload = value as Record<string, unknown>;
    return isValidRenderPlan(payload.renderPlan)
        && Array.isArray(payload.lines)
        && typeof payload.imageUnchanged === 'boolean';
}

function isValidRecord(value: unknown): value is PersistentRenderPlanRecord {
    if (!value || typeof value !== 'object') return false;
    const record = value as Record<string, unknown>;
    return typeof record.key === 'string'
        && typeof record.bytes === 'number'
        && Number.isFinite(record.bytes)
        && record.bytes >= 0
        && typeof record.lastAccessedAt === 'number'
        && typeof record.expiresAt === 'number'
        && isValidPayload(record.payload);
}

function resolveIndexedDb(options: PersistentRenderCacheOptions): IDBFactory | null | undefined {
    if (options.indexedDB !== undefined) return options.indexedDB;
    try {
        return globalThis.indexedDB;
    } catch {
        // 沙盒 iframe 或受限隐私模式下访问 globalThis.indexedDB 可能直接抛 SecurityError。
        return undefined;
    }
}

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
    });
}

function idbTransactionDone(transaction: IDBTransaction): Promise<void> {
    return new Promise((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB transaction failed'));
        transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB transaction aborted'));
    });
}

function iterateCursor(index: IDBIndex, onEntry: (cursor: IDBCursorWithValue) => void): Promise<void> {
    return new Promise((resolve, reject) => {
        const request = index.openCursor();
        request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) {
                resolve();
                return;
            }
            onEntry(cursor);
            cursor.continue();
        };
        request.onerror = () => reject(request.error ?? new Error('IndexedDB cursor failed'));
    });
}

/** 创建可注入依赖的 IndexedDB L3 持久化 LRU 渲染计划缓存实例；所有方法均为无异常降级语义。 */
export function createPersistentRenderCache(options: PersistentRenderCacheOptions = {}): PersistentRenderCache {
    const dbName = options.dbName ?? PERSISTENT_RENDER_CACHE_DB_NAME;
    const storeName = options.storeName ?? PERSISTENT_RENDER_CACHE_STORE_NAME;
    const maxBytes = options.maxBytes ?? PERSISTENT_RENDER_CACHE_MAX_BYTES;
    const ttlMs = options.ttlMs ?? PERSISTENT_RENDER_CACHE_TTL_MS;
    const now = options.now ?? (() => Date.now());

    let dbPromise: Promise<IDBDatabase> | undefined;
    let openedFactory: IDBFactory | undefined;

    const resetConnection = (factory: IDBFactory): void => {
        if (openedFactory === factory) {
            dbPromise = undefined;
            openedFactory = undefined;
        }
    };

    const openDb = (): Promise<IDBDatabase> | undefined => {
        const factory = resolveIndexedDb(options);
        if (!factory) return undefined;
        if (dbPromise && openedFactory === factory) return dbPromise;
        openedFactory = factory;
        dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
            let request: IDBOpenDBRequest;
            try {
                request = factory.open(dbName, PERSISTENT_RENDER_CACHE_DB_VERSION);
            } catch (error) {
                reject(error);
                return;
            }
            request.onupgradeneeded = () => {
                const db = request.result;
                const store = db.objectStoreNames.contains(storeName)
                    ? request.transaction!.objectStore(storeName)
                    : db.createObjectStore(storeName, {keyPath: 'key'});
                if (!store.indexNames.contains(LAST_ACCESSED_INDEX)) {
                    store.createIndex(LAST_ACCESSED_INDEX, 'lastAccessedAt');
                }
            };
            request.onsuccess = () => {
                const db = request.result;
                db.onversionchange = () => {
                    db.close();
                    resetConnection(factory);
                };
                db.onclose = () => {
                    resetConnection(factory);
                };
                resolve(db);
            };
            request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'));
        }).catch((error) => {
            resetConnection(factory);
            throw error;
        });
        return dbPromise;
    };

    return {
        async get(key: string): Promise<PersistentRenderPlanPayload | undefined> {
            if (!key) return undefined;
            try {
                const db = await openDb();
                if (!db) return undefined;
                const readTx = db.transaction(storeName, 'readonly');
                const record = await idbRequest(readTx.objectStore(storeName).get(key)) as unknown;
                await idbTransactionDone(readTx);
                if (!record) return undefined;
                const timestamp = now();
                const writeTx = db.transaction(storeName, 'readwrite');
                const writeStore = writeTx.objectStore(storeName);
                if (!isValidRecord(record) || record.expiresAt <= timestamp) {
                    writeStore.delete(key);
                    await idbTransactionDone(writeTx);
                    return undefined;
                }
                writeStore.put({...record, lastAccessedAt: timestamp} satisfies PersistentRenderPlanRecord);
                await idbTransactionDone(writeTx);
                return record.payload;
            } catch {
                return undefined;
            }
        },

        async put(key: string, payload: PersistentRenderPlanPayload): Promise<boolean> {
            if (!key || ttlMs <= 0 || !isValidPayload(payload)) return false;
            const bytes = estimatePersistentRenderPlanBytes(payload);
            if (bytes > maxBytes) return false;
            try {
                const db = await openDb();
                if (!db) return false;
                const timestamp = now();
                const tx = db.transaction(storeName, 'readwrite');
                const store = tx.objectStore(storeName);
                const index = store.index(LAST_ACCESSED_INDEX);
                let totalBytes = bytes;
                const live: Array<{key: string; bytes: number}> = [];
                await iterateCursor(index, (cursor) => {
                    const record = cursor.value as Partial<PersistentRenderPlanRecord> | undefined;
                    if (!record
                        || typeof record.key !== 'string'
                        || typeof record.bytes !== 'number'
                        || !Number.isFinite(record.bytes)
                        || record.bytes < 0
                        || typeof record.expiresAt !== 'number'
                        || record.expiresAt <= timestamp) {
                        cursor.delete();
                        return;
                    }
                    if (record.key === key) return;
                    totalBytes += record.bytes;
                    live.push({key: record.key, bytes: record.bytes});
                });
                let victimIndex = 0;
                while (totalBytes > maxBytes && victimIndex < live.length) {
                    const victim = live[victimIndex++];
                    store.delete(victim.key);
                    totalBytes -= victim.bytes;
                }
                store.put({
                    key,
                    payload,
                    bytes,
                    lastAccessedAt: timestamp,
                    expiresAt: timestamp + ttlMs,
                } satisfies PersistentRenderPlanRecord);
                await idbTransactionDone(tx);
                return true;
            } catch {
                return false;
            }
        },

        async delete(key: string): Promise<boolean> {
            if (!key) return false;
            try {
                const db = await openDb();
                if (!db) return false;
                const tx = db.transaction(storeName, 'readwrite');
                tx.objectStore(storeName).delete(key);
                await idbTransactionDone(tx);
                return true;
            } catch {
                return false;
            }
        },

        async clear(): Promise<boolean> {
            try {
                const db = await openDb();
                if (!db) return false;
                const tx = db.transaction(storeName, 'readwrite');
                tx.objectStore(storeName).clear();
                await idbTransactionDone(tx);
                return true;
            } catch {
                return false;
            }
        },
    };
}

/** 供内容脚本共享的默认 IndexedDB L3 持久化渲染计划缓存单例。 */
export const persistentRenderCache: PersistentRenderCache = createPersistentRenderCache();
