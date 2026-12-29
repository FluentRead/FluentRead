/**
 * @file src/features/local-translation/offscreen/artifactStore.ts
 *
 * 文件职责：保存本地翻译模型的分块文件并执行可恢复的多源与加速镜像下载。
 * 主要内容：预索引工件查表、可选跨浏览器共享目录（FluentRead/translation）优先复用与最佳努力写回、流式边下边算 SHA-256 校验与断点续传盘面复验、有界并发分块读写与字节计数、支持自动优选/降权记忆、魔搭社区及自定义 HTTPS 加速镜像的多源回退和离线读取，并在流式接收前拦截 HTML 错误页与长度不符响应；下载内存有明确上限，拒绝响应立即释放未读正文，清理不阻塞镜像回退。
 * 模块边界：只操作专属 Cache Storage 与可选共享模型目录仓，不保存页面状态、不初始化推理引擎，也不向下载源发送翻译文本。
 */
import {demoteMirrorOrigin, orderMirrorUrls, rememberPreferredMirrorOrigin, resetPreferredMirrorOrigins} from '@/src/core/assets/mirrors';
import {huggingFaceDownloadOrigins} from '@/src/platform/http/modelDownloads';
import {cancelUnreadResponseBody} from '@/src/platform/http/runtime';
import {
    openSharedModelNamespaceCache,
    type SharedModelEntryIdentity,
    type SharedModelNamespaceCache,
} from '@/src/shared/onnx/sharedModelDirectory';
import {sha256} from '@noble/hashes/sha256';
import frozenArtifacts from '@/src/core/config/localTranslationArtifacts.json';
import {
    LOCAL_TRANSLATION_MODELSCOPE_REPOS,
    getLocalTranslationModel,
    normalizeLocalTranslationMirrorUrl,
    normalizeLocalTranslationSourcePreference,
    type LocalTranslationDownloadOptions,
} from '@/src/core/config/localTranslation';

export interface TranslationArtifact {
    repo: string;
    revision: string;
    path: string;
    size: number;
    sha256: string;
}
export const LOCAL_MODEL_CACHE = 'fluent-read-local-models-v2';
export const MODEL_CHUNK_SIZE = 4 * 1024 * 1024;
const CACHE_BATCH_CONCURRENCY = 16;
const OFFICIAL_ORIGIN = 'https://huggingface.co';
const openedCaches = new WeakMap<CacheStorage, Promise<Cache>>();
const metadata = frozenArtifacts as Record<string, {revision: string; files: Omit<TranslationArtifact, 'repo' | 'revision'>[]}>;

function openLocalModelCache(): Promise<Cache> {
    const storage = caches;
    const cached = openedCaches.get(storage);
    if (cached) return cached;
    const pending = storage.open(LOCAL_MODEL_CACHE).catch((error) => {
        openedCaches.delete(storage);
        throw error;
    });
    openedCaches.set(storage, pending);
    return pending;
}

export function getTranslationArtifacts(model: unknown): TranslationArtifact[] {
    return getLocalTranslationModel(model).repositories.flatMap((repo) => {
        const entry = metadata[repo];
        return entry ? entry.files.map((file) => ({...file, repo, revision: entry.revision})) : [];
    });
}

export function artifactUrl(file: TranslationArtifact): string {
    return `${OFFICIAL_ORIGIN}/${file.repo}/resolve/${file.revision}/${file.path}`;
}

export function translationArtifactDownloadUrls(
    file: TranslationArtifact,
    options?: LocalTranslationDownloadOptions,
): string[] {
    const preference = normalizeLocalTranslationSourcePreference(options?.preference);
    const customMirror = normalizeLocalTranslationMirrorUrl(options?.mirrorUrl);
    const hfOrigins = huggingFaceDownloadOrigins(preference);
    const hfUrls = hfOrigins.map((origin) => `${origin}/${file.repo}/resolve/${file.revision}/${file.path}`);
    const modelScopeRepo = LOCAL_TRANSLATION_MODELSCOPE_REPOS[file.repo];
    const modelScopeUrl = modelScopeRepo ? `https://modelscope.cn/models/${modelScopeRepo}/resolve/master/${file.path}` : undefined;
    const builtinUrls = modelScopeUrl
        ? (hfOrigins[0] === OFFICIAL_ORIGIN ? [...hfUrls, modelScopeUrl] : [hfUrls[0]!, modelScopeUrl, ...hfUrls.slice(1)])
        : hfUrls;
    const orderedBuiltin = preference === 'auto' ? orderMirrorUrls(builtinUrls) : builtinUrls;
    if (!customMirror) return orderedBuiltin;
    const customUrl = `${customMirror}/${file.repo}/resolve/${file.revision}/${file.path}`;
    return [customUrl, ...orderedBuiltin.filter((url) => url !== customUrl)];
}

export function resetTranslationDownloadOriginMemory(): void {
    resetPreferredMirrorOrigins();
}

const artifactsByUrl = new Map<string, TranslationArtifact>();
for (const [repo, entry] of Object.entries(metadata)) {
    for (const file of entry.files) {
        const artifact: TranslationArtifact = {...file, repo, revision: entry.revision};
        artifactsByUrl.set(artifactUrl(artifact), artifact);
    }
}

function chunkKey(file: TranslationArtifact, index: number): string {
    return `${artifactUrl(file)}?fluent-read-part=${index}`;
}
function receiptKey(file: TranslationArtifact): string {
    return `${artifactUrl(file)}?fluent-read-verified=${file.sha256}`;
}
function abortIfNeeded(signal?: AbortSignal): void {
    if (signal?.aborted) throw new DOMException('Download paused', 'AbortError');
}
function formatSha256(digest: ReturnType<typeof sha256.create>): string {
    return Array.from(digest.digest(), (value) => value.toString(16).padStart(2, '0')).join('');
}
async function allChunksPresent(cache: Cache, file: TranslationArtifact): Promise<boolean> {
    // 单次列举该文件的分块键，不读模型内容，也不遍历其他模型。
    const keys = new Set((await cache.keys(artifactUrl(file), {ignoreSearch: true})).map(request => request.url));
    for (let index = 0; index < Math.ceil(file.size / MODEL_CHUNK_SIZE); index++) {
        if (!keys.has(chunkKey(file, index))) return false;
    }
    return true;
}

/** 收据只能证明写入时校验成功；分块后来被清理时必须重新下载。 */
export async function artifactComplete(file: TranslationArtifact): Promise<boolean> {
    const cache = await openLocalModelCache();
    const receipt = await cache.match(receiptKey(file));
    if (!receipt) return false;
    cancelUnreadResponseBody(receipt);
    return allChunksPresent(cache, file);
}

export async function artifactDownloadedBytes(file: TranslationArtifact): Promise<number> {
    const cache = await openLocalModelCache();
    const chunkCount = Math.ceil(file.size / MODEL_CHUNK_SIZE);
    const keys = new Set((await cache.keys(artifactUrl(file), {ignoreSearch: true})).map(request => request.url));
    let contiguous = 0;
    while (contiguous < chunkCount && keys.has(chunkKey(file, contiguous))) contiguous++;
    if (contiguous === 0) return 0;
    let bytes = 0;
    for (let start = 0; start < contiguous; start += CACHE_BATCH_CONCURRENCY) {
        const end = Math.min(start + CACHE_BATCH_CONCURRENCY, contiguous);
        const settled = await Promise.allSettled(
            Array.from({length: end - start}, (_, offset) => cache.match(chunkKey(file, start + offset))),
        );
        let firstRejection: unknown;
        let hasRejection = false;
        const parts: Array<Response | undefined> = [];
        for (const result of settled) {
            if (result.status === 'fulfilled') {
                if (result.value) cancelUnreadResponseBody(result.value);
                parts.push(result.value);
            } else if (!hasRejection) {
                hasRejection = true;
                firstRejection = result.reason;
            }
        }
        if (hasRejection) throw firstRejection;
        for (const part of parts) {
            const expected = Math.min(MODEL_CHUNK_SIZE, file.size - bytes);
            if (!part || Number(part.headers.get('Content-Length')) !== expected) return bytes;
            bytes += expected;
        }
    }
    return bytes;
}

/** 撤销单文件收据但保留全部分块，供显式重试重新计算哈希。 */
export async function invalidateTranslationArtifactReceipt(file: TranslationArtifact): Promise<void> {
    const cache = await openLocalModelCache();
    await cache.delete(receiptKey(file));
}

export async function removeTranslationArtifact(file: TranslationArtifact): Promise<void> {
    const cache = await openLocalModelCache();
    await cache.delete(receiptKey(file));
    const chunkCount = Math.ceil(file.size / MODEL_CHUNK_SIZE);
    for (let start = 0; start < chunkCount; start += CACHE_BATCH_CONCURRENCY) {
        const end = Math.min(start + CACHE_BATCH_CONCURRENCY, chunkCount);
        await Promise.all(
            Array.from({length: end - start}, (_, offset) => cache.delete(chunkKey(file, start + offset))),
        );
    }
}

async function readArtifactChunks(cache: Cache, file: TranslationArtifact): Promise<Blob> {
    const chunkCount = Math.ceil(file.size / MODEL_CHUNK_SIZE);
    const parts = new Array<Blob>(chunkCount);
    let nextIndex = 0;
    let failed = false;
    const worker = async (): Promise<void> => {
        while (!failed && nextIndex < chunkCount) {
            const index = nextIndex++;
            const part = await cache.match(chunkKey(file, index));
            if (!part) throw new Error('LOCAL_TRANSLATION_NOT_DOWNLOADED');
            if (failed) {
                cancelUnreadResponseBody(part);
                return;
            }
            parts[index] = await part.blob();
        }
    };
    const workerCount = Math.min(CACHE_BATCH_CONCURRENCY, chunkCount);
    await Promise.all(
        Array.from({length: workerCount}, () => worker().catch((error) => {
            failed = true;
            throw error;
        })),
    );
    const blob = new Blob(parts, {type: file.path.endsWith('.json') ? 'application/json' : 'application/octet-stream'});
    if (blob.size !== file.size) throw new Error('LOCAL_TRANSLATION_INTEGRITY');
    return blob;
}

/** 优先读取已校验的跨浏览器共享目录文件句柄（避免 322 分块拷贝），未命中时回退专属 Cache Storage。 */
async function matchSharedArtifactDirect(file: TranslationArtifact): Promise<Response | undefined> {
    const sharedCache = await openSharedTranslationCache(file);
    if (!sharedCache) return undefined;
    try {
        const response = await sharedCache.match(artifactUrl(file));
        if (!response) return undefined;
        const length = Number(response.headers.get('Content-Length'));
        if (Number.isSafeInteger(length) && length !== file.size) {
            cancelUnreadResponseBody(response);
            return undefined;
        }
        return response;
    } catch {
        return undefined;
    }
}

/** Reconstruct a file from disk-backed blobs, avoiding a model-sized JS buffer. */
export async function translationArtifactBlob(file: TranslationArtifact): Promise<Blob> {
    const shared = await matchSharedArtifactDirect(file);
    if (shared) {
        const sharedBlob = await shared.blob();
        if (sharedBlob.size === file.size) return sharedBlob;
    }
    const cache = await openLocalModelCache();
    const receipt = await cache.match(receiptKey(file));
    if (!receipt) throw new Error('LOCAL_TRANSLATION_NOT_DOWNLOADED');
    cancelUnreadResponseBody(receipt);
    return readArtifactChunks(cache, file);
}

/** Transformers.js can only read our verified files; it cannot download on inference. */
export async function matchTranslationArtifact(request: string | Request): Promise<Response | undefined> {
    const key = typeof request === 'string' ? request : request.url;
    const artifact = artifactsByUrl.get(key);
    if (!artifact) return undefined;
    const shared = await matchSharedArtifactDirect(artifact);
    if (shared) return shared;
    const cache = await openLocalModelCache();
    const receipt = await cache.match(receiptKey(artifact));
    if (!receipt) return undefined;
    cancelUnreadResponseBody(receipt);
    return new Response(await readArtifactChunks(cache, artifact), {headers: {'Content-Length': String(artifact.size)}});
}

async function writeVerifiedReceipt(cache: Cache, file: TranslationArtifact, signal: AbortSignal): Promise<void> {
    abortIfNeeded(signal);
    await cache.put(receiptKey(file), new Response(JSON.stringify({size: file.size, sha256: file.sha256})));
    abortIfNeeded(signal);
}

function formatHex(bytes: Uint8Array): string {
    return Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
}

async function verifyArtifact(file: TranslationArtifact, signal: AbortSignal): Promise<void> {
    const cache = await openLocalModelCache();
    let hash: string;
    if (file.size <= MODEL_CHUNK_SIZE && typeof crypto !== 'undefined' && typeof crypto.subtle?.digest === 'function') {
        abortIfNeeded(signal);
        const part = await cache.match(chunkKey(file, 0));
        if (!part) throw new Error('LOCAL_TRANSLATION_INTEGRITY');
        const bytes = await part.arrayBuffer();
        abortIfNeeded(signal);
        hash = formatHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
    } else {
        const digest = sha256.create();
        for (let index = 0; index < Math.ceil(file.size / MODEL_CHUNK_SIZE); index++) {
            abortIfNeeded(signal);
            const part = await cache.match(chunkKey(file, index));
            if (!part) throw new Error('LOCAL_TRANSLATION_INTEGRITY');
            digest.update(new Uint8Array(await part.arrayBuffer()));
        }
        hash = formatSha256(digest);
    }
    if (hash !== file.sha256) {
        await removeTranslationArtifact(file);
        throw new Error('LOCAL_TRANSLATION_INTEGRITY');
    }
    await writeVerifiedReceipt(cache, file, signal);
}

async function verifyStreamingArtifact(
    cache: Cache,
    file: TranslationArtifact,
    digest: ReturnType<typeof sha256.create>,
    signal: AbortSignal,
): Promise<void> {
    abortIfNeeded(signal);
    if (formatSha256(digest) !== file.sha256 || !await allChunksPresent(cache, file)) {
        await removeTranslationArtifact(file);
        throw new Error('LOCAL_TRANSLATION_INTEGRITY');
    }
    await writeVerifiedReceipt(cache, file, signal);
}

const CHUNK_WRITE_PIPELINE_DEPTH = 2;

async function writeArtifactFromStream(
    cache: Cache,
    file: TranslationArtifact,
    reader: ReadableStreamDefaultReader<Uint8Array>,
    initialOffset: number,
    signal: AbortSignal,
    progress: (bytes: number, verifying: boolean) => void,
    onReadTick?: (phase: 'before' | 'after') => void,
): Promise<void> {
    let offset = initialOffset;
    const streamingDigest = offset === 0 ? sha256.create() : undefined;
    let buffer = new Uint8Array(Math.min(MODEL_CHUNK_SIZE, file.size - offset));
    let filled = 0;
    let index = offset / MODEL_CHUNK_SIZE;
    const inFlightPuts = new Set<Promise<void>>();
    let hasPutError = false;
    let putError: unknown;
    const enqueuePut = async (chunkIndex: number, data: Uint8Array<ArrayBuffer>, length: number) => {
        abortIfNeeded(signal);
        while (inFlightPuts.size >= CHUNK_WRITE_PIPELINE_DEPTH) {
            await inFlightPuts.values().next().value;
            if (hasPutError) throw putError;
        }
        abortIfNeeded(signal);
        const task = cache.put(chunkKey(file, chunkIndex), new Response(data, {
            headers: {'Content-Length': String(length)},
        })).catch((error) => {
            if (!hasPutError) {
                hasPutError = true;
                putError = error;
            }
        }).finally(() => {
            inFlightPuts.delete(task);
        });
        inFlightPuts.add(task);
    };
    try {
        while (true) {
            abortIfNeeded(signal);
            if (hasPutError) throw putError;
            onReadTick?.('before');
            const {done, value} = await reader.read();
            onReadTick?.('after');
            if (done) break;
            if (offset + filled + value.byteLength > file.size) throw new Error('LOCAL_TRANSLATION_INTEGRITY');
            streamingDigest?.update(value);
            let cursor = 0;
            while (cursor < value.byteLength) {
                const count = Math.min(buffer.byteLength - filled, value.byteLength - cursor);
                buffer.set(value.subarray(cursor, cursor + count), filled);
                cursor += count;
                filled += count;
                if (filled === buffer.byteLength) {
                    const chunkData = buffer;
                    const chunkLength = filled;
                    offset += chunkLength;
                    filled = 0;
                    buffer = new Uint8Array(Math.min(MODEL_CHUNK_SIZE, file.size - offset));
                    await enqueuePut(index++, chunkData, chunkLength);
                }
            }
            progress(offset + filled, false);
        }
    } finally {
        if (inFlightPuts.size > 0) await Promise.all(inFlightPuts);
    }
    if (hasPutError) throw putError;
    abortIfNeeded(signal);
    if (offset !== file.size) throw new Error('LOCAL_TRANSLATION_NETWORK');
    progress(offset, true);
    if (streamingDigest) await verifyStreamingArtifact(cache, file, streamingDigest, signal);
    else await verifyArtifact(file, signal);
}

function sharedTranslationArtifactIdentity(file: TranslationArtifact): SharedModelEntryIdentity {
    return {
        namespace: 'translation',
        modelId: file.repo,
        revision: file.revision,
        file: file.path,
        folder: file.repo.replaceAll('/', '__'),
        maxBytes: Math.max(file.size, 512 * 1024 * 1024),
    };
}

async function openSharedTranslationCache(file: TranslationArtifact): Promise<SharedModelNamespaceCache | undefined> {
    const identity = sharedTranslationArtifactIdentity(file);
    try {
        return await openSharedModelNamespaceCache({resolveIdentity: () => identity});
    } catch {
        return undefined;
    }
}

async function hydrateArtifactFromSharedDirectory(
    sharedCache: SharedModelNamespaceCache,
    file: TranslationArtifact,
    signal: AbortSignal,
    progress: (bytes: number, verifying: boolean) => void,
): Promise<boolean> {
    abortIfNeeded(signal);
    const shared = await sharedCache.match(artifactUrl(file)).catch(() => undefined);
    if (!shared) return false;
    const cache = await openLocalModelCache();
    const reader = shared.body!.getReader();
    try {
        await writeArtifactFromStream(cache, file, reader, 0, signal, progress);
        return true;
    } catch {
        abortIfNeeded(signal);
        await removeTranslationArtifact(file);
        return false;
    } finally {
        void reader.cancel().catch(() => undefined);
        reader.releaseLock();
    }
}

async function persistArtifactToSharedDirectory(
    sharedCache: SharedModelNamespaceCache | undefined,
    file: TranslationArtifact,
): Promise<void> {
    if (!sharedCache) return;
    try {
        const blob = await translationArtifactBlob(file);
        await sharedCache.put(artifactUrl(file), new Response(blob, {
            headers: {'Content-Length': String(file.size)},
        }));
    } catch {
        // 共享目录写权限缺失或磁盘异常不撤销已完成的本机模型下载。
    }
}

async function receiveArtifact(
    file: TranslationArtifact,
    sourceUrl: string,
    signal: AbortSignal,
    progress: (bytes: number, verifying: boolean) => void,
): Promise<void> {
    const cache = await openLocalModelCache();
    let offset = await artifactDownloadedBytes(file);
    if (offset === file.size) {
        progress(offset, true);
        await verifyArtifact(file, signal);
        return;
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener('abort', abort, {once: true});
    let timer: ReturnType<typeof setTimeout> | undefined;
    const armTimeout = (ms: number) => {
        clearTimeout(timer);
        timer = setTimeout(abort, ms);
    };
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let response: Response | undefined;
    try {
        abortIfNeeded(signal);
        armTimeout(15_000);
        response = await fetch(sourceUrl, {
            signal: controller.signal,
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
            headers: offset ? {Range: `bytes=${offset}-`} : {},
        });
        if (!response.ok || !response.body) throw new Error('LOCAL_TRANSLATION_NETWORK');
        if (/text\/html/iu.test(response.headers?.get('Content-Type') || '')) {
            throw new Error('LOCAL_TRANSLATION_NETWORK');
        }
        if (response.status === 206) {
            const range = /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(response.headers.get('Content-Range') || '');
            if (!range || Number(range[1]) !== offset || Number(range[2]) !== file.size - 1 || Number(range[3]) !== file.size) {
                throw new Error('LOCAL_TRANSLATION_INTEGRITY');
            }
        } else if (response.status === 200) {
            const contentLength = !response.headers?.get('Content-Encoding') ? response.headers?.get('Content-Length') : null;
            if (contentLength !== null && contentLength !== undefined) {
                const parsedLength = Number(contentLength);
                if (Number.isFinite(parsedLength) && parsedLength >= 0 && parsedLength !== file.size) {
                    throw new Error('LOCAL_TRANSLATION_INTEGRITY');
                }
            }
            if (offset) {
                // Some sources ignore Range. Replacing chunks from zero keeps the cache coherent.
                await removeTranslationArtifact(file);
                offset = 0;
            }
        } else {
            throw new Error('LOCAL_TRANSLATION_NETWORK');
        }
        reader = response.body.getReader();
        await writeArtifactFromStream(cache, file, reader, offset, signal, progress, (phase) => {
            if (phase === 'before') armTimeout(45_000);
            else clearTimeout(timer);
        });
    } finally {
        clearTimeout(timer);
        controller.abort();
        if (reader) void reader.cancel().catch(() => undefined);
        else if (response) cancelUnreadResponseBody(response);
        reader?.releaseLock();
        signal.removeEventListener('abort', abort);
    }
}

export async function downloadTranslationArtifact(
    file: TranslationArtifact,
    signal: AbortSignal,
    progress: (bytes: number, verifying: boolean) => void,
    options?: LocalTranslationDownloadOptions,
): Promise<void> {
    abortIfNeeded(signal);
    const complete = await artifactComplete(file);
    abortIfNeeded(signal);
    if (complete) { progress(file.size, false); return; }
    // 旧收据可能指向缺块；修复期间不能让其他读取者看到未经重新校验的文件。
    await invalidateTranslationArtifactReceipt(file);
    abortIfNeeded(signal);
    const sharedCache = await openSharedTranslationCache(file);
    if (sharedCache && await hydrateArtifactFromSharedDirectory(sharedCache, file, signal, progress)) {
        return;
    }
    const sources = translationArtifactDownloadUrls(file, options);
    let lastError: unknown;
    for (const sourceUrl of sources) {
        abortIfNeeded(signal);
        try {
            await receiveArtifact(file, sourceUrl, signal, progress);
            rememberPreferredMirrorOrigin(sourceUrl);
            await persistArtifactToSharedDirectory(sharedCache, file);
            return;
        } catch (error) {
            abortIfNeeded(signal);
            if (error instanceof Error && error.name === 'QuotaExceededError') throw error;
            demoteMirrorOrigin(sourceUrl);
            lastError = error;
        }
    }
    throw lastError;
}
