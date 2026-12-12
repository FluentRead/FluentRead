/**
 * @file src/features/local-tts/offscreen/modelCache.ts
 * 文件职责：下载、检查、取消和清除 Kokoro 本地 TTS 模型及少量默认音色文件。
 * 主要内容：固定版本与文件清单，优先验证固定缓存并在用户已授权共享目录（FluentRead/tts）时优先流式校验复用与最佳努力写回，下载前通过 hasSufficientStorage 校验存储配额余量并支持外部 AbortSignal 与 cancelLocalTtsModelPrepare 取消在途下载；仅在未命中时检查旧 main 别名来源并释放未读响应流；下载会话内记住可用下载源偏好以避免逐文件重复超时；保留精确固定版本的历史镜像缓存而不再访问该旧下载源；仅显式准备时迁移已验证旧别名，合并真实字节进度并管理下载与清除互斥。
 * 模块边界：只负责缓存文件与可选共享模型目录仓读写，不初始化推理 Worker，不决定朗读策略，也不访问网页。
 */

import {hasSufficientStorage} from '@/src/core/edge-ai/storageBudget';
import {isModelCacheSource, withModelDownload, type ModelSourcePreference} from '@/src/platform/http/modelDownloads';
import {
    openSharedModelNamespaceCache,
    type SharedModelEntryIdentity,
    type SharedModelNamespaceCache,
} from '@/src/shared/onnx/sharedModelDirectory';
import {
    createDownloadProgressTracker,
    type DownloadFileProgress,
    type DownloadProgress,
} from '@/src/core/download/progress';

import {
    LOCAL_TTS_MODEL,
    LOCAL_TTS_MODEL_CACHE_NAME,
    LOCAL_TTS_MODEL_ID,
    LOCAL_TTS_MODEL_REPOSITORY,
    LOCAL_TTS_MODEL_REVISION,
    LOCAL_TTS_MODEL_STATE_KEY,
    LOCAL_TTS_VOICE_CACHE_NAME,
    LOCAL_TTS_VOICE_PATH,
    type LocalTtsVoiceId,
} from '@/src/core/config/localTts';

export const LOCAL_TTS_MODEL_REMOTE_HOST = 'https://huggingface.co/' as const;

/** @remarks fp32 模型的实际推理只需要这组文件；README 和其他量化版本不进入缓存。 */
export const LOCAL_TTS_MODEL_FILES = [
    'config.json',
    'tokenizer.json',
    'tokenizer_config.json',
    'onnx/model.onnx',
] as const;

/** 早期版本的缓存文件只在显式清除时处理，避免升级检查误删用户资源。 */
export const LOCAL_TTS_LEGACY_MODEL_FILES = [
    'onnx/model_q4f16.onnx',
] as const;

export const LOCAL_TTS_VOICES: readonly LocalTtsVoiceId[] = [
    'zf_001',
    'zm_009',
    'af_maple',
    'bf_vale',
];

const MODEL_FILE_DOWNLOAD_TIMEOUT_MS = 300_000;
const MODEL_FILE_DOWNLOAD_CONCURRENCY = 3;
const cacheHandlesByStorage = new WeakMap<CacheStorage, Map<string, Promise<Cache>>>();
const pendingDownloads = new Map<string, Promise<void>>();
let activeDownloadController: AbortController | null = null;
let removingFiles = false;

function openLocalTtsCache(name: string): Promise<Cache> {
    let map = cacheHandlesByStorage.get(caches);
    if (!map) {
        map = new Map<string, Promise<Cache>>();
        cacheHandlesByStorage.set(caches, map);
    }
    let handle = map.get(name);
    if (!handle) {
        const currentMap = map;
        handle = caches.open(name).catch((error) => {
            currentMap.delete(name);
            throw error;
        });
        currentMap.set(name, handle);
    }
    return handle;
}

export interface CacheLocalTtsModelOptions {
    readonly signal?: AbortSignal;
    readonly preference?: ModelSourcePreference;
    readonly customMirrorUrl?: string;
}

function createLocalTtsAbortError(): DOMException {
    return new DOMException('本地 TTS 模型下载已取消', 'AbortError');
}

function assertNotAborted(signal?: AbortSignal): void {
    if (signal?.aborted) throw createLocalTtsAbortError();
}

async function assertLocalTtsStorageBudget(): Promise<void> {
    const estimate = await (typeof navigator === 'undefined' ? undefined : navigator.storage?.estimate?.().catch(() => undefined));
    if (!hasSufficientStorage(estimate, LOCAL_TTS_MODEL.downloadSizeMb * 1_000_000)) {
        throw new DOMException('本地 TTS 模型存储空间不足', 'QuotaExceededError');
    }
}

function cancelResponseBody(response: Response | undefined): void {
    try {
        void response?.body?.cancel?.().catch(() => undefined);
    } catch {
        // 忽略已锁或不可取消的底层响应流。
    }
}

function usableCachedResponse(response: Response | undefined, sourceUrl: string, allowUnmarked: boolean): boolean {
    if (!response?.ok) return false;
    const source = response.headers.get('X-FluentRead-Model-Source');
    return (source !== null && isModelCacheSource(sourceUrl, source)) || (allowUnmarked && source === null);
}

export function getLocalTtsModelFileUrl(file: string): string {
    return `${LOCAL_TTS_MODEL_REMOTE_HOST}${LOCAL_TTS_MODEL_REPOSITORY}/resolve/${LOCAL_TTS_MODEL_REVISION}/${file}`;
}

/** Transformers.js 默认用 main 作为 Cache Storage key；固定版本仍作为真实下载源。 */
export function getLocalTtsModelLoaderUrl(file: string): string {
    return `${LOCAL_TTS_MODEL_REMOTE_HOST}${LOCAL_TTS_MODEL_REPOSITORY}/resolve/main/${file}`;
}

export function getLocalTtsVoiceRemoteUrl(voice: LocalTtsVoiceId): string {
    return `${LOCAL_TTS_VOICE_PATH}/${voice}.bin`;
}

export function getLocalTtsVoiceCacheUrl(voice: LocalTtsVoiceId): string {
    return getLocalTtsVoiceRemoteUrl(voice);
}

const SHARED_TTS_MODEL_FILES = new Map<string, SharedModelEntryIdentity>([
    ...LOCAL_TTS_MODEL_FILES.map((file): [string, SharedModelEntryIdentity] => [
        getLocalTtsModelFileUrl(file),
        {
            namespace: 'tts',
            modelId: LOCAL_TTS_MODEL_ID,
            revision: LOCAL_TTS_MODEL_REVISION,
            folder: 'kokoro-82m',
            file,
            maxBytes: 512 * 1024 * 1024,
        },
    ]),
    ...LOCAL_TTS_VOICES.map((voice): [string, SharedModelEntryIdentity] => [
        getLocalTtsVoiceRemoteUrl(voice),
        {
            namespace: 'tts',
            modelId: LOCAL_TTS_MODEL_ID,
            revision: LOCAL_TTS_MODEL_REVISION,
            folder: 'kokoro-82m',
            file: `voices/${voice}.bin`,
            maxBytes: 16 * 1024 * 1024,
        },
    ]),
]);

function resolveLocalTtsSharedIdentity(request: RequestInfo | URL): SharedModelEntryIdentity | undefined {
    const url = typeof request === 'string' ? request : request instanceof URL ? request.toString() : request.url;
    return SHARED_TTS_MODEL_FILES.get(url);
}

async function openSharedLocalTtsModelCache(): Promise<SharedModelNamespaceCache | undefined> {
    try {
        return await openSharedModelNamespaceCache({resolveIdentity: resolveLocalTtsSharedIdentity});
    } catch {
        return undefined;
    }
}

async function fetchIntoCache(
    cache: Cache,
    sourceUrl: string,
    cacheUrls: readonly string[],
    progress: DownloadFileProgress,
    preference: ModelSourcePreference,
    onResolvedSource: (source: string) => void,
    signal: AbortSignal,
    ensureStorageBudget: () => Promise<void>,
    customMirrorUrl?: string,
    sharedCache?: SharedModelNamespaceCache,
): Promise<void> {
    assertNotAborted(signal);
    const existing = await (async (): Promise<Response | undefined> => {
        for (const cacheUrl of cacheUrls) {
            const response = await cache.match(cacheUrl);
            if (usableCachedResponse(response, sourceUrl, cacheUrl === sourceUrl)) return response;
            cancelResponseBody(response);
        }
        return undefined;
    })();
    if (existing) {
        try {
            progress.cached(Number(existing.headers.get('Content-Length')));
            // 显式准备才迁移已验证旧 main 副本；状态查询不改变文件缓存。
            const pinnedMatch = await cache.match(sourceUrl);
            const hasPinned = usableCachedResponse(pinnedMatch, sourceUrl, true);
            cancelResponseBody(pinnedMatch);
            if (!hasPinned) {
                await cache.put(sourceUrl, existing.clone());
            }
            for (const cacheUrl of cacheUrls) {
                if (cacheUrl !== sourceUrl) {
                    const aliasMatch = await cache.match(cacheUrl);
                    const hasProvenAlias = usableCachedResponse(aliasMatch, sourceUrl, false);
                    cancelResponseBody(aliasMatch);
                    if (hasProvenAlias) await cache.delete(cacheUrl);
                }
            }
        } finally {
            cancelResponseBody(existing);
        }
        return;
    }
    assertNotAborted(signal);
    await ensureStorageBudget();
    assertNotAborted(signal);
    if (sharedCache) {
        const shared = await sharedCache.match(sourceUrl).catch(() => undefined);
        if (shared) {
            try {
                const headers = new Headers(shared.headers);
                headers.set('X-FluentRead-Model-Source', sourceUrl);
                await cache.put(sourceUrl, new Response(shared.body, {
                    status: 200,
                    headers,
                }));
                progress.cached(Number(shared.headers.get('Content-Length')));
                return;
            } catch {
                await cache.delete(sourceUrl).catch(() => undefined);
                cancelResponseBody(shared);
            }
        }
    }
    assertNotAborted(signal);
    await withModelDownload(sourceUrl, async (response, source) => {
        const headers = new Headers(response.headers);
        headers.set('X-FluentRead-Model-Source', source);
        await cache.put(sourceUrl, new Response(response.body, {
            status: response.status,
            statusText: response.statusText,
            headers,
        }));
        onResolvedSource(source);
    }, {
        timeoutMs: MODEL_FILE_DOWNLOAD_TIMEOUT_MS,
        preference,
        customMirrorUrl,
        signal,
        onProgress: progress.advance,
    });
    if (sharedCache) {
        const persisted = await cache.match(sourceUrl).catch(() => undefined);
        if (persisted) {
            await sharedCache.put(sourceUrl, persisted).catch(() => undefined);
        }
    }
    progress.complete();
}

async function cacheLocalTtsModelNow(
    onProgress: ((progress: DownloadProgress) => void) | undefined,
    signal: AbortSignal,
    options: CacheLocalTtsModelOptions,
): Promise<void> {
    if (typeof caches === 'undefined') throw new Error('当前浏览器不支持本地 TTS 模型缓存');
    assertNotAborted(signal);
    // 模型权重占绝大部分体积；各文件的真实大小在开始接收后才知道，此前按声明的下载体积计算。
    const tracker = createDownloadProgressTracker(
        LOCAL_TTS_MODEL_FILES.length + LOCAL_TTS_VOICES.length,
        LOCAL_TTS_MODEL.downloadSizeMb * 1_000_000,
        progress => onProgress?.(progress),
    );
    // 同一轮下载内一旦某个来源可用即沿用，避免主源不可达时其余文件重复经历超时回退。
    let resolvedPreference: ModelSourcePreference = options.preference ?? 'auto';
    let storageBudgetCheck: Promise<void> | null = null;
    const ensureStorageBudget = async () => {
        if (!storageBudgetCheck) {
            storageBudgetCheck = assertLocalTtsStorageBudget().catch((error) => {
                storageBudgetCheck = null;
                throw error;
            });
        }
        await storageBudgetCheck;
    };
    const rememberSource = (source: string) => {
        if (source.startsWith('https://huggingface.co/')) resolvedPreference = 'official';
        else if (source.startsWith('https://hf-mirror.com/')) resolvedPreference = 'mirror';
    };
    const [sharedCache, cache, voiceCache] = await Promise.all([
        openSharedLocalTtsModelCache(),
        openLocalTtsCache(LOCAL_TTS_MODEL_CACHE_NAME),
        openLocalTtsCache(LOCAL_TTS_VOICE_CACHE_NAME),
    ]);
    const tasks: Array<{cache: Cache; sourceUrl: string; cacheUrls: readonly string[]; progress: DownloadFileProgress}> = [
        ...LOCAL_TTS_MODEL_FILES.map((file) => {
            const pinnedUrl = getLocalTtsModelFileUrl(file);
            return {
                cache,
                sourceUrl: pinnedUrl,
                cacheUrls: [pinnedUrl, getLocalTtsModelLoaderUrl(file)] as readonly string[],
                progress: tracker.file(),
            };
        }),
        ...LOCAL_TTS_VOICES.map((voice) => ({
            cache: voiceCache,
            sourceUrl: getLocalTtsVoiceRemoteUrl(voice),
            cacheUrls: [getLocalTtsVoiceCacheUrl(voice)] as readonly string[],
            progress: tracker.file(),
        })),
    ];

    const runTask = (task: (typeof tasks)[number], taskSignal: AbortSignal) => fetchIntoCache(
        task.cache,
        task.sourceUrl,
        task.cacheUrls,
        task.progress,
        resolvedPreference,
        rememberSource,
        taskSignal,
        ensureStorageBudget,
        options.customMirrorUrl,
        sharedCache,
    );

    // 首个文件先完成以确定可用下载源与存储配额，其余资源按有界并发重叠网络往返；任一失败立即中止兄弟下载。
    await runTask(tasks[0]!, signal);
    const parallelAbort = new AbortController();
    const onParallelAbort = () => parallelAbort.abort();
    signal.addEventListener('abort', onParallelAbort, {once: true});
    if (signal.aborted) parallelAbort.abort();
    let nextIndex = 1;
    let firstError: unknown;
    let hasError = false;
    const workerCount = Math.min(MODEL_FILE_DOWNLOAD_CONCURRENCY, tasks.length - 1);
    try {
        await Promise.all(Array.from({length: workerCount}, async () => {
            while (!hasError && nextIndex < tasks.length) {
                const task = tasks[nextIndex++]!;
                try {
                    await runTask(task, parallelAbort.signal);
                } catch (error) {
                    if (!hasError) {
                        hasError = true;
                        firstError = error;
                        parallelAbort.abort();
                    }
                }
            }
        }));
    } finally {
        signal.removeEventListener('abort', onParallelAbort);
    }
    if (hasError) throw firstError;
}

/** 取消当前进行中的本地 TTS 模型下载；无在途下载时返回 false。 */
export function cancelLocalTtsModelPrepare(): boolean {
    if (!activeDownloadController) return false;
    activeDownloadController.abort();
    return true;
}

/** 对同一版本的并发下载只保留一个网络任务；进度由首个发起者的回调统一发布。 */
export function cacheLocalTtsModelFiles(
    onProgress?: (progress: DownloadProgress) => void,
    options: CacheLocalTtsModelOptions = {},
): Promise<void> {
    if (removingFiles) return Promise.reject(new Error('正在清除本地 TTS 模型，请稍后重试'));
    if (options.signal?.aborted) return Promise.reject(createLocalTtsAbortError());
    const existing = pendingDownloads.get(LOCAL_TTS_MODEL_ID);
    if (existing) return existing;
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onExternalAbort, {once: true});
    activeDownloadController = controller;
    const pending = cacheLocalTtsModelNow(onProgress, controller.signal, options).finally(() => {
        options.signal?.removeEventListener('abort', onExternalAbort);
        if (activeDownloadController === controller) activeDownloadController = null;
        if (pendingDownloads.get(LOCAL_TTS_MODEL_ID) === pending) pendingDownloads.delete(LOCAL_TTS_MODEL_ID);
    });
    pendingDownloads.set(LOCAL_TTS_MODEL_ID, pending);
    return pending;
}

export async function isLocalTtsModelCached(): Promise<boolean> {
    if (typeof caches === 'undefined' || removingFiles) return false;
    const [modelCache, voiceCache] = await Promise.all([
        openLocalTtsCache(LOCAL_TTS_MODEL_CACHE_NAME),
        openLocalTtsCache(LOCAL_TTS_VOICE_CACHE_NAME),
    ]);
    const modelFiles = await Promise.all(LOCAL_TTS_MODEL_FILES.map(async (file) => {
        const pinnedUrl = getLocalTtsModelFileUrl(file);
        const loaderUrl = getLocalTtsModelLoaderUrl(file);
        const pinned = await modelCache.match(pinnedUrl);
        const pinnedOk = usableCachedResponse(pinned, pinnedUrl, true);
        cancelResponseBody(pinned);
        if (pinnedOk) return true;
        const loader = await modelCache.match(loaderUrl);
        const loaderOk = usableCachedResponse(loader, pinnedUrl, false);
        cancelResponseBody(loader);
        return loaderOk;
    }));
    const voiceFiles = await Promise.all(LOCAL_TTS_VOICES.map(async (voice) => {
        const url = getLocalTtsVoiceCacheUrl(voice);
        const cached = await voiceCache.match(url);
        const ok = usableCachedResponse(cached, url, true);
        cancelResponseBody(cached);
        return ok;
    }));
    return modelFiles.every(Boolean) && voiceFiles.every(Boolean);
}

export async function removeLocalTtsModelFiles(): Promise<void> {
    if (typeof caches === 'undefined') throw new Error('当前浏览器不支持本地 TTS 模型缓存');
    if (pendingDownloads.size) throw new Error('本地 TTS 模型正在下载，请完成后再清除模型');
    if (removingFiles) throw new Error('正在清除本地 TTS 模型，请稍后重试');
    removingFiles = true;
    try {
        const [modelCache, voiceCache] = await Promise.all([
            openLocalTtsCache(LOCAL_TTS_MODEL_CACHE_NAME),
            openLocalTtsCache(LOCAL_TTS_VOICE_CACHE_NAME),
        ]);
        const removableModelFiles = [...LOCAL_TTS_MODEL_FILES, ...LOCAL_TTS_LEGACY_MODEL_FILES];
        const deletions = await Promise.allSettled([
            ...removableModelFiles.flatMap((file) => [
                modelCache.delete(getLocalTtsModelFileUrl(file)),
                modelCache.delete(getLocalTtsModelLoaderUrl(file)),
            ]),
            ...LOCAL_TTS_VOICES.map((voice) => voiceCache.delete(getLocalTtsVoiceCacheUrl(voice))),
        ]);
        const failed = deletions.find((result) => result.status === 'rejected');
        if (failed?.status === 'rejected') throw failed.reason;
    } finally {
        removingFiles = false;
    }
}

export {LOCAL_TTS_MODEL_STATE_KEY};
