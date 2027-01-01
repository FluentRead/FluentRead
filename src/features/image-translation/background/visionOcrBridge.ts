/**
 * @file src/features/image-translation/background/visionOcrBridge.ts
 * 文件职责：在后台组合层桥接统一云端视觉引擎（cloud/visionEngine）与既有视觉大模型翻译传输能力，使韩语/俄语/阿拉伯语/希伯来语、智能混合与显式 AI 视觉请求均可端到端 1-RTT 运行。
 * 主要内容：复用 `createUnifiedVisionEngine` 修复 privacy 图片授权（allowPrivacyImageInput）、system_role/user_role 隔离（attachTranslationProviderConfig）、thinkingOverride: false、JPEG 缩放编码端口与内容摘要缓存；同时保留 `recognize` 兼容旧识别契约与 `translateStructured` 供后台 1-RTT 重绘链路使用。
 * 模块边界：仅通过注入的服务配置、翻译传输、编码与缓存端口运行，不直接访问 browser.storage、Offscreen 文档或具体厂商 HTTP 协议。
 */
import {resolveModelVisionCapability, type ModelVisionOverrides} from '@/src/core/config/vision';
import {normalizePrivacyPolicy} from '@/src/core/privacy/policy';
import type {TranslationConfigSource, TranslationProviderConfigSnapshot, TranslationRequestMessage} from '@/src/services/translation/types';
import {
    createUnifiedVisionEngine,
    type VisionCacheEntry,
    type VisionCachePort,
    type VisionEngineRequest,
    type VisionEngineResult,
    type VisionImageEncodePort,
} from '../cloud/visionEngine';
import {getUnsupportedLocalOcrLanguageLabel} from '../ocrLanguages';
import type {ImageRecognitionProfile, TextRecognitionResult} from '../ocr/recognitionPipeline';

export interface VisionOcrBridgeDependencies {
    readonly getService: () => string;
    readonly getModel: (service: string) => string;
    readonly getModelVisionOverrides?: () => ModelVisionOverrides | undefined;
    readonly getConfig?: () => TranslationConfigSource | TranslationProviderConfigSnapshot;
    readonly isPrivacyImageAllowed?: () => boolean;
    readonly translateWithImage: (request: TranslationRequestMessage) => Promise<string | string[]>;
    readonly encodeImage?: VisionImageEncodePort;
    readonly cache?: VisionCachePort;
    readonly maxSide?: number;
    readonly jpegQuality?: number;
}

export interface VisionOcrBridgeRequest {
    readonly sourceLanguage: string;
    readonly profile: ImageRecognitionProfile;
    readonly width: number;
    readonly height: number;
    readonly signal?: AbortSignal;
    readonly timeoutMs: number;
    readonly requestId: string;
    readonly allowPrivacyImageInput?: boolean;
    readonly bypassCache?: boolean;
}

export type VisionStructuredTranslateRequest = Omit<VisionEngineRequest, 'mode'> & {
    readonly mode?: 'translate' | 'transcribe';
};

export interface VisionOcrBridge {
    isVisionAvailable(): boolean;
    translateStructured(image: string, options: VisionStructuredTranslateRequest): Promise<VisionEngineResult>;
    recognize(image: string, options: VisionOcrBridgeRequest): Promise<TextRecognitionResult>;
}

const DEFAULT_VISION_CACHE_LIMIT = 32;
const DEFAULT_VISION_IDB_CACHE_LIMIT = 256;
const DEFAULT_VISION_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const VISION_CACHE_DB_NAME = 'fluentread-vision-cache';
export const VISION_CACHE_STORE_NAME = 'entries';
const VISION_CACHE_UPDATED_INDEX = 'by-updatedAt';

interface StoredVisionCacheRecord {
    readonly key: string;
    readonly entry: VisionCacheEntry;
    readonly updatedAt: number;
}

export interface VisionIndexedDbCacheOptions {
    readonly indexedDB?: IDBFactory | null;
    readonly dbName?: string;
    readonly storeName?: string;
    readonly maxEntries?: number;
    readonly memoryLimit?: number;
    readonly ttlMs?: number;
    readonly now?: () => number;
}

function isVisionCacheEntry(value: unknown): value is VisionCacheEntry {
    if (!value || typeof value !== 'object') return false;
    const candidate = value as Record<string, unknown>;
    return Array.isArray(candidate.regions) && typeof candidate.droppedCount === 'number';
}

function createBoundedMemoryVisionCache(
    maxEntries: number,
    ttlMs: number,
    now: () => number,
): VisionCachePort {
    const entries = new Map<string, {entry: VisionCacheEntry; updatedAt: number}>();
    return {
        get(key) {
            const hit = entries.get(key);
            if (!hit) return undefined;
            if (now() - hit.updatedAt > ttlMs) {
                entries.delete(key);
                return undefined;
            }
            entries.delete(key);
            entries.set(key, {entry: hit.entry, updatedAt: now()});
            return hit.entry;
        },
        set(key, entry) {
            if (entries.has(key)) entries.delete(key);
            entries.set(key, {entry, updatedAt: now()});
            if (entries.size > maxEntries) {
                entries.delete(entries.keys().next().value!);
            }
        },
    };
}

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
    });
}

function idbTransactionDone(tx: IDBTransaction): Promise<void> {
    return new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    });
}

/** 创建轻量级 IndexedDB LRU 视觉缓存（默认 256 条、24 小时 TTL）；环境缺少或禁用 IndexedDB 时自动回退 32 条内存 LRU。 */
export function createIndexedDbVisionCache(options: VisionIndexedDbCacheOptions = {}): VisionCachePort {
    const maxEntries = options.maxEntries ?? DEFAULT_VISION_IDB_CACHE_LIMIT;
    const ttlMs = options.ttlMs ?? DEFAULT_VISION_CACHE_TTL_MS;
    const now = options.now ?? (() => Date.now());
    const dbName = options.dbName ?? VISION_CACHE_DB_NAME;
    const storeName = options.storeName ?? VISION_CACHE_STORE_NAME;
    const memory = createBoundedMemoryVisionCache(options.memoryLimit ?? DEFAULT_VISION_CACHE_LIMIT, ttlMs, now);
    const factory = options.indexedDB !== undefined ? options.indexedDB : globalThis.indexedDB;
    if (!factory) return memory;

    let dbPromise: Promise<IDBDatabase> | undefined;
    const resetDbConnection = (promise?: Promise<IDBDatabase>) => {
        if (!promise || dbPromise === promise) dbPromise = undefined;
    };
    const openDb = (): Promise<IDBDatabase> => {
        if (!dbPromise) {
            const pending = new Promise<IDBDatabase>((resolve, reject) => {
                let request: IDBOpenDBRequest;
                try {
                    request = factory.open(dbName, 1);
                } catch (error) {
                    reject(error);
                    return;
                }
                request.onupgradeneeded = () => {
                    const db = request.result;
                    const store = db.objectStoreNames.contains(storeName)
                        ? request.transaction!.objectStore(storeName)
                        : db.createObjectStore(storeName, {keyPath: 'key'});
                    if (!store.indexNames.contains(VISION_CACHE_UPDATED_INDEX)) {
                        store.createIndex(VISION_CACHE_UPDATED_INDEX, 'updatedAt');
                    }
                };
                request.onsuccess = () => {
                    const db = request.result;
                    db.onversionchange = () => {
                        db.close?.();
                        resetDbConnection(pending);
                    };
                    db.onclose = () => {
                        resetDbConnection(pending);
                    };
                    resolve(db);
                };
                request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'));
            }).catch((error) => {
                resetDbConnection(pending);
                throw error;
            });
            dbPromise = pending;
        }
        return dbPromise;
    };

    const pruneOverflow = async (store: IDBObjectStore): Promise<void> => {
        const count = await idbRequest(store.count());
        let toDelete = count - maxEntries;
        if (toDelete <= 0) return;
        const index = store.index(VISION_CACHE_UPDATED_INDEX);
        await new Promise<void>((resolve, reject) => {
            const cursorReq = index.openCursor();
            cursorReq.onsuccess = () => {
                const cursor = cursorReq.result;
                if (!cursor || toDelete <= 0) {
                    resolve();
                    return;
                }
                cursor.delete();
                toDelete -= 1;
                cursor.continue();
            };
            cursorReq.onerror = () => reject(cursorReq.error ?? new Error('IndexedDB cursor failed'));
        });
    };

    const handleDbError = (error: unknown) => {
        if (error instanceof Error && error.name === 'InvalidStateError') {
            resetDbConnection();
        }
    };

    return {
        async get(key) {
            try {
                const db = await openDb();
                const readTx = db.transaction(storeName, 'readonly');
                const record = await idbRequest(readTx.objectStore(storeName).get(key)) as StoredVisionCacheRecord | undefined;
                if (!record || !isVisionCacheEntry(record.entry) || typeof record.updatedAt !== 'number') {
                    return undefined;
                }
                const currentTime = now();
                if (currentTime - record.updatedAt > ttlMs) {
                    const deleteTx = db.transaction(storeName, 'readwrite');
                    deleteTx.objectStore(storeName).delete(key);
                    await idbTransactionDone(deleteTx);
                    return undefined;
                }
                if (currentTime !== record.updatedAt) {
                    const touchTx = db.transaction(storeName, 'readwrite');
                    touchTx.objectStore(storeName).put({key, entry: record.entry, updatedAt: currentTime} satisfies StoredVisionCacheRecord);
                    await idbTransactionDone(touchTx);
                }
                return record.entry;
            } catch (error) {
                handleDbError(error);
                return memory.get(key);
            }
        },
        async set(key, entry) {
            try {
                const db = await openDb();
                const tx = db.transaction(storeName, 'readwrite');
                const store = tx.objectStore(storeName);
                store.put({key, entry, updatedAt: now()} satisfies StoredVisionCacheRecord);
                await pruneOverflow(store);
                await idbTransactionDone(tx);
            } catch (error) {
                handleDbError(error);
                memory.set(key, entry);
            }
        },
    };
}

function createLegacyFallbackConfig(service: string, model: string): TranslationConfigSource {
    return {
        service,
        from: 'auto',
        to: 'zh-Hans',
        useCache: false,
        enableAIContext: false,
        privacyProtection: normalizePrivacyPolicy({enabled: false}),
        privacyProtectionSecretTerms: [],
        model: {[service]: model},
        customModel: {},
        proxy: {},
        custom: '',
        deeplx: '',
        newApiUrl: '',
        minimaxBillingPlan: '',
        minimaxRegion: '',
        mimoBillingPlan: '',
        mimoRegion: '',
        azureOpenaiEndpoint: '',
        customBody: {},
        system_role: {},
        user_role: {},
        deepseekApiType: '',
        deepseekThinkingMode: '',
    };
}

/** 创建后台 AI 视觉识图与 1-RTT 视觉翻译桥接器：统一委托给 cloud/visionEngine。 */
export function createVisionLlmOcrBridge(dependencies: VisionOcrBridgeDependencies): VisionOcrBridge {
    const cache = dependencies.cache ?? createIndexedDbVisionCache();
    const resolveConfig = (): TranslationConfigSource | TranslationProviderConfigSnapshot => {
        if (dependencies.getConfig) return dependencies.getConfig();
        const service = dependencies.getService();
        return createLegacyFallbackConfig(service, dependencies.getModel(service));
    };
    const isVisionAvailable = (): boolean => {
        const service = dependencies.getService();
        const model = dependencies.getModel(service);
        return resolveModelVisionCapability(service, model, dependencies.getModelVisionOverrides?.()) === 'supported';
    };

    const engine = createUnifiedVisionEngine({
        getConfig: resolveConfig,
        getService: dependencies.getService,
        getModel: dependencies.getModel,
        getModelVisionOverrides: dependencies.getModelVisionOverrides,
        translateWithImage: dependencies.translateWithImage,
        encodeImage: dependencies.encodeImage,
        cache,
        maxSide: dependencies.maxSide,
        jpegQuality: dependencies.jpegQuality,
    });

    const resolveAllowPrivacy = (explicit?: boolean): boolean => {
        if (explicit !== undefined) return explicit;
        if (dependencies.isPrivacyImageAllowed) return dependencies.isPrivacyImageAllowed();
        const currentConfig = resolveConfig();
        return currentConfig.privacyProtection?.enabled !== true;
    };

    const translateStructured = (
        image: string,
        options: VisionStructuredTranslateRequest,
    ): Promise<VisionEngineResult> => engine.translate(image, {
        ...options,
        mode: options.mode ?? 'translate',
        allowPrivacyImageInput: resolveAllowPrivacy(options.allowPrivacyImageInput),
    });

    const recognize = async (image: string, options: VisionOcrBridgeRequest): Promise<TextRecognitionResult> => {
        if (!isVisionAvailable()) {
            const unsupported = getUnsupportedLocalOcrLanguageLabel(options.sourceLanguage);
            if (unsupported) {
                throw new Error(`当前本地 PaddleOCR 暂不支持${unsupported}文字识别，请先在设置中为图片翻译配置支持 AI 视觉识图的模型`);
            }
            throw new Error('当前图片翻译服务模型不支持 AI 视觉识图，请先配置支持识图的 AI 模型或切回本地识别');
        }
        const result = await engine.translate(image, {
            sourceLanguage: options.sourceLanguage,
            targetLanguage: options.sourceLanguage === 'auto' ? 'en' : options.sourceLanguage,
            profile: options.profile,
            mode: 'transcribe',
            width: options.width,
            height: options.height,
            signal: options.signal,
            timeoutMs: options.timeoutMs,
            requestId: options.requestId,
            bypassCache: options.bypassCache,
            allowPrivacyImageInput: resolveAllowPrivacy(options.allowPrivacyImageInput),
        });
        const scaled = result.scaledRegions ?? [];
        return {
            providerId: 'vision-llm',
            kind: 'vision-llm',
            lines: scaled.map((region) => ({
                text: region.source,
                bbox: {
                    x0: region.pixelBbox.x0,
                    y0: region.pixelBbox.y0,
                    x1: region.pixelBbox.x1,
                    y1: region.pixelBbox.y1,
                },
                confidence: 0.9,
            })),
        };
    };

    return {isVisionAvailable, translateStructured, recognize};
}

