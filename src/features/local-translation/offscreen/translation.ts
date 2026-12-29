/**
 * @file src/features/local-translation/offscreen/translation.ts
 *
 * 文件职责：在 Offscreen Document 中管理本地翻译 Worker、模型缓存和请求取消。
 * 主要内容：串行复用模型 Worker，排队和模型状态读取期间可取消并释放请求；在途请求取消先立即拒绝调用方并向 Worker 发送协作取消，在宽限期内完成排空即可保留热模型，超时或显式释放才终止实例；按设备内存保温并保护仍有效的任务，显式释放使旧代状态等待和队列失效；按模型切换时终止旧实例，隔离旧实例的迟到错误，并提供下载、状态、清除、单条文本翻译和保留单会话串行安全的批量翻译 translateLocalBatch。
 * 模块边界：Worker 回复先经 feature 公共协议校验，不读取配置、不访问宿主网页 DOM；模型目录和语言码解析由 core 负责。
 */
import {createLocalInferenceBudget, withLocalInferenceBudget} from '@/src/shared/onnx/resources';
import {localModelIdleMs, sharedLocalModelResidency} from '@/src/shared/onnx/modelResidency';
import {createWorkerAbortError, resolveExtensionAssetUrl, toWorkerError} from '@/src/shared/onnx/workerHelpers';
import {
    getLocalTranslationModel,
    LOCAL_TRANSLATION_MODELS,
    normalizeLocalTranslationModel,
    type LocalTranslationModelId,
} from '@/src/core/config/localTranslation';
import {resolveLocalTranslationLanguageCode} from '@/src/core/language/localTranslation';
import {createLocalTranslationDownloadManager} from './downloads';
import type {LocalTranslationDownloadOptions, LocalTranslationDownloadSnapshot} from '@/src/core/config/localTranslation';
import {readWorkerRequestId} from '@/src/core/messaging/validation';
import {parseLocalTranslationWorkerResponse, type LocalTranslationWorkerCommand as WorkerCommand, type LocalTranslationWorkerResponse as WorkerResponse} from '../workerProtocol';

interface PendingWorkerRequest {
    readonly resolve: (response: WorkerResponse) => void;
    readonly reject: (error: unknown) => void;
    readonly timeout: number;
    readonly signal?: AbortSignal;
    readonly onAbort?: () => void;
    aborted?: boolean;
    drainTimer?: number;
}

export interface LocalTranslationRequest {
    readonly model?: unknown;
    readonly text: string;
    readonly sourceLanguage?: unknown;
    readonly targetLanguage?: unknown;
    readonly sourceLanguageDetectionText?: unknown;
    readonly format?: 'plain' | 'inline-markup';
    readonly priority?: 'interactive' | 'batch';
}

const TRANSLATION_TIMEOUT_MS = 120_000;
const CANCEL_DRAIN_TIMEOUT_MS = 1_500;
// Wllama (1–2 GB) 解码在取消后需要更宽限的协作排空时间，避免 1.5s 误杀热模型；仍保留有界安全上限。
const HUNYUAN_CANCEL_DRAIN_TIMEOUT_MS = 30_000;
const PACKED_LOCAL_BATCH_PREFIX = '__FR_LOCAL_BATCH_V1__:';
const OPUS_PACKED_BATCH_MAX_ITEMS = 12;
const HUNYUAN_PACKED_BATCH_MAX_ITEMS = 8;
const HUNYUAN_PACKED_BATCH_MAX_CHARS = 1_600;

let translationWorker: Worker | null = null;
let workerGeneration = 0;
let translationWorkerModel: LocalTranslationModelId | '' = '';
const loadedOpusModels = new Set<LocalTranslationModelId>();
let workerRequestId = 0;
const pendingWorkerRequests = new Map<number, PendingWorkerRequest>();
const runInTranslationQueue = createLocalInferenceBudget(1);
let cancellationGeneration = 0;
let translationLifetime = new AbortController();
let activeTranslations = 0;
let idleDisposeTimer: number | undefined;
const readyModels = new Map<LocalTranslationModelId, number>();
let notifyDownloads: ((state: LocalTranslationDownloadSnapshot) => Promise<void>) | undefined;
function syncReadyModels(snapshot: LocalTranslationDownloadSnapshot): void {
    for (const task of snapshot.tasks) {
        if (task.phase === 'ready') readyModels.set(task.model, task.updatedAt);
        else readyModels.delete(task.model);
    }
}
const downloads = createLocalTranslationDownloadManager({
    onChange: (state) => {
        syncReadyModels(state);
        return notifyDownloads?.(state) || Promise.resolve();
    },
    beforeRemove: (model) => {
        readyModels.delete(model);
        if (translationWorkerModel === model || loadedOpusModels.has(model)) {
            clearIdleDispose();
            terminateWorker(new Error('LOCAL_TRANSLATION_MODEL_REMOVED'));
        }
    },
});

export function configureLocalTranslationDownloadNotifications(notify: (state: LocalTranslationDownloadSnapshot) => Promise<void>): void {
    notifyDownloads = notify;
}

const createAbortError = () => createWorkerAbortError('本地翻译请求已取消');

/** 状态读取不拥有 Worker；取消时释放串行槽，但不声称中止底层 Cache Storage。 */
function readStatus(signal: AbortSignal | undefined, lifetime: AbortSignal): Promise<LocalTranslationDownloadSnapshot> {
    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (callback: () => void) => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener('abort', onAbort);
            lifetime.removeEventListener('abort', onAbort);
            callback();
        };
        const onAbort = () => finish(() => reject(createAbortError()));
        signal?.addEventListener('abort', onAbort, {once: true});
        lifetime.addEventListener('abort', onAbort, {once: true});
        void Promise.resolve().then(() => {
            if (signal?.aborted || lifetime.aborted) throw createAbortError();
            return downloads.status();
        }).then(value => finish(() => resolve(value)), error => finish(() => reject(error)));
    });
}

function clearIdleDispose(): void {
    if (idleDisposeTimer === undefined) return;
    window.clearTimeout(idleDisposeTimer);
    idleDisposeTimer = undefined;
}

function rejectPending(error: Error): void {
    const pending = [...pendingWorkerRequests.values()];
    pendingWorkerRequests.clear();
    pending.forEach((item) => {
        window.clearTimeout(item.timeout);
        if (item.drainTimer !== undefined) window.clearTimeout(item.drainTimer);
        if (item.signal && item.onAbort) item.signal.removeEventListener('abort', item.onAbort);
        item.reject(error);
    });
}

function terminateWorker(error?: Error): void {
    workerGeneration++;
    clearIdleDispose();
    const current = translationWorker;
    translationWorker = null;
    translationWorkerModel = '';
    loadedOpusModels.clear();
    sharedLocalModelResidency.markDisposed('local-translation');
    current?.terminate();
    if (error) rejectPending(error);
}

function scheduleIdleDispose(): void {
    clearIdleDispose();
    if (!translationWorker || activeTranslations > 0) return;
    idleDisposeTimer = window.setTimeout(() => {
        idleDisposeTimer = undefined;
        terminateWorker();
    }, localModelIdleMs());
}

function getWorker(): Worker {
    if (translationWorker) return translationWorker;
    const workerUrl = resolveExtensionAssetUrl('localTranslationWorker.js', window.location.href);
    const worker = new Worker(workerUrl, {type: 'module'});
    worker.onmessage = (event: MessageEvent<unknown>) => {
        if (translationWorker !== worker) return;
        const requestId = readWorkerRequestId(event.data);
        if (requestId === undefined) return;
        const pending = pendingWorkerRequests.get(requestId);
        if (!pending) return;
        pendingWorkerRequests.delete(requestId);
        window.clearTimeout(pending.timeout);
        if (pending.drainTimer !== undefined) window.clearTimeout(pending.drainTimer);
        if (pending.signal && pending.onAbort) pending.signal.removeEventListener('abort', pending.onAbort);
        if (pending.aborted) {
            pending.reject(createAbortError());
            return;
        }
        let response: WorkerResponse;
        try { response = parseLocalTranslationWorkerResponse(event.data); }
        catch (error) { pending.reject(error); return; }
        if (response.success || response.retrySingleThread) pending.resolve(response);
        else pending.reject(new Error(response.error || '本地翻译 Worker 失败'));
    };
    worker.onerror = (event) => {
        if (translationWorker !== worker) return;
        terminateWorker(new Error(event.message || '本地翻译 Worker 已停止'));
    };
    translationWorker = worker;
    return worker;
}

function requestWorker(message: Extract<WorkerCommand, {type: 'translate'}>, timeoutMs: number, signal?: AbortSignal): Promise<WorkerResponse> {
    clearIdleDispose();
    const generation = workerGeneration;
    const cancellation = cancellationGeneration;
    return withLocalInferenceBudget(async () => {
        if (generation !== workerGeneration) throw createAbortError();
        const deadline=Date.now()+timeoutMs;
        const response=await requestWorkerNow(message,timeoutMs,signal);
        if (!response.retrySingleThread) return response;
        if (cancellation !== cancellationGeneration || signal?.aborted) throw createAbortError();
        if (response.error === 'LOCAL_TRANSLATION_NOT_DOWNLOADED' || response.error === 'LOCAL_TRANSLATION_INTEGRITY') {
            throw new Error(response.error);
        }
        terminateWorker();
        return requestWorkerNow({...message,singleThread:true},Math.max(1,deadline-Date.now()),signal);
    }, signal, message.priority ?? 'interactive');
}

function requestWorkerNow(
    message: WorkerCommand,
    timeoutMs: number,
    signal?: AbortSignal,
): Promise<WorkerResponse> {
    clearIdleDispose();
    const requestedModel = normalizeLocalTranslationModel(message.model);
    const requestedEngine = getLocalTranslationModel(requestedModel).engine;
    if (translationWorker && translationWorkerModel && translationWorkerModel !== requestedModel) {
        const currentEngine = getLocalTranslationModel(translationWorkerModel).engine;
        // 两个 OPUS 模型共用 Worker 内 LRU(2) 会话缓存，切换时避免终止重建导致 ORT WASM 重编译。
        if (currentEngine !== 'opus' || requestedEngine !== 'opus') {
            terminateWorker(new Error('本地翻译模型已切换'));
        }
    }

    const worker = getWorker();
    if (signal?.aborted) {
        terminateWorker();
        return Promise.reject(createAbortError());
    }
    translationWorkerModel = requestedModel;
    if (requestedEngine === 'opus') loadedOpusModels.add(requestedModel);
    const releaseResidency = sharedLocalModelResidency.acquire('local-translation', () => terminateWorker());
    const requestId = ++workerRequestId;
    return new Promise<WorkerResponse>((resolve, reject) => {
        const timeout = window.setTimeout(() => {
            terminateWorker(new Error(`本地翻译 Worker 超过 ${timeoutMs / 1000} 秒，已终止以保护浏览器性能`));
        }, timeoutMs);
        const onAbort = () => {
            pending.aborted = true;
            window.clearTimeout(pending.timeout);
            try {
                worker.postMessage({type: 'cancel', requestId});
            } catch {
                terminateWorker(createAbortError());
                return;
            }
            const drainTimeoutMs = getLocalTranslationModel(requestedModel).engine === 'hunyuan'
                ? HUNYUAN_CANCEL_DRAIN_TIMEOUT_MS
                : CANCEL_DRAIN_TIMEOUT_MS;
            pending.drainTimer = window.setTimeout(() => {
                terminateWorker(createAbortError());
            }, drainTimeoutMs);
        };
        const pending: PendingWorkerRequest = {resolve, reject, timeout, signal, onAbort};
        pendingWorkerRequests.set(requestId, pending);
        signal?.addEventListener('abort', onAbort, {once: true});
        try {
            worker.postMessage({
                ...message,
                requestId,
                model: requestedModel,
            });
        } catch (error) {
            window.clearTimeout(timeout);
            if (signal) signal.removeEventListener('abort', onAbort);
            pendingWorkerRequests.delete(requestId);
            const workerError = toWorkerError(error, '无法启动本地翻译 Worker');
            terminateWorker(workerError);
            reject(workerError);
        }
    }).finally(releaseResidency);
}

function modelResult(response: WorkerResponse, fallback: string): string {
    if (!response.success || typeof response.result !== 'string' || !response.result.trim()) {
        throw new Error(response.error || fallback);
    }
    return response.result;
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    return new Promise<T>((resolve, reject) => {
        let settled = false;
        const finish = (callback: () => void) => {
            if (settled) return;
            settled = true;
            signal.removeEventListener('abort', onAbort);
            callback();
        };
        const onAbort = () => finish(() => reject(createAbortError()));
        signal.addEventListener('abort', onAbort, {once: true});
        void promise.then(
            (value) => finish(() => resolve(value)),
            (error) => finish(() => reject(error)),
        );
    });
}

function linkAbortSignals(
    batchSignal: AbortSignal | undefined,
    itemSignal: AbortSignal | undefined,
): {signal?: AbortSignal; cleanup: () => void} {
    if (!itemSignal) return {signal: batchSignal, cleanup: () => undefined};
    if (!batchSignal) return {signal: itemSignal, cleanup: () => undefined};
    const controller = new AbortController();
    const abort = () => controller.abort();
    batchSignal.addEventListener('abort', abort, {once: true});
    itemSignal.addEventListener('abort', abort, {once: true});
    return {
        signal: controller.signal,
        cleanup: () => {
            batchSignal.removeEventListener('abort', abort);
            itemSignal.removeEventListener('abort', abort);
        },
    };
}

export interface LocalTranslationBatchItem extends LocalTranslationRequest {
    readonly id?: string;
    readonly signal?: AbortSignal;
}

export type LocalTranslationBatchItemResult =
    | {readonly index: number; readonly id?: string; readonly success: true; readonly result: string; readonly loadMs?: number}
    | {readonly index: number; readonly id?: string; readonly success: false; readonly cancelled?: true; readonly error: string};

export interface LocalTranslationBatchOptions {
    readonly signal?: AbortSignal;
    readonly priority?: 'interactive' | 'batch';
    readonly onModelLoad?: (ms: number) => void;
}

function parsePackedBatchResult(raw: unknown, expectedLength: number): string[] | null {
    if (typeof raw !== 'string' || !raw.startsWith(PACKED_LOCAL_BATCH_PREFIX)) return null;
    try {
        const parsed: unknown = JSON.parse(raw.slice(PACKED_LOCAL_BATCH_PREFIX.length));
        if (Array.isArray(parsed) && parsed.length === expectedLength
            && parsed.every(item => typeof item === 'string' && item.trim().length > 0)) {
            return parsed as string[];
        }
    } catch {
        return null;
    }
    return null;
}

interface PackableBatchEntry {
    readonly index: number;
    readonly id?: string;
    readonly item: LocalTranslationBatchItem;
    readonly model: LocalTranslationModelId;
    readonly sourceLanguage: string;
    readonly targetLanguage: string;
}

function resolveBatchEntryMeta(request: LocalTranslationRequest):
    | {readonly kind: 'direct'; readonly value: string}
    | {readonly kind: 'translate'; readonly model: LocalTranslationModelId; readonly sourceLanguage: string; readonly targetLanguage: string} {
    if (typeof request.text !== 'string' || !request.text.trim()) return {kind: 'direct', value: request.text || ''};
    const model = normalizeLocalTranslationModel(request.model);
    const detectionText = typeof request.sourceLanguageDetectionText === 'string'
        && request.sourceLanguageDetectionText.trim() ? request.sourceLanguageDetectionText : request.text;
    const sourceLanguage = resolveLocalTranslationLanguageCode(model, request.sourceLanguage, detectionText);
    const targetLanguage = resolveLocalTranslationLanguageCode(model, request.targetLanguage);
    if (sourceLanguage === targetLanguage) return {kind: 'direct', value: request.text};
    return {kind: 'translate', model, sourceLanguage, targetLanguage};
}

function linkPackedRunSignals(
    batchSignal: AbortSignal | undefined,
    itemSignals: ReadonlyArray<AbortSignal | undefined>,
): {signal?: AbortSignal; allItemsAborted: () => boolean; cleanup: () => void} {
    const definedItemSignals = itemSignals.filter((item): item is AbortSignal => item !== undefined);
    if (definedItemSignals.length === 0 || definedItemSignals.length < itemSignals.length) {
        return {signal: batchSignal, allItemsAborted: () => false, cleanup: () => undefined};
    }
    const controller = new AbortController();
    const isAllItemsAborted = () => definedItemSignals.every((item) => item.aborted);
    const onBatchAbort = () => controller.abort();
    const onItemAbort = () => {
        if (isAllItemsAborted()) controller.abort();
    };
    batchSignal?.addEventListener('abort', onBatchAbort, {once: true});
    for (const item of definedItemSignals) {
        item.addEventListener('abort', onItemAbort, {once: true});
    }
    return {
        signal: controller.signal,
        allItemsAborted: isAllItemsAborted,
        cleanup: () => {
            batchSignal?.removeEventListener('abort', onBatchAbort);
            for (const item of definedItemSignals) {
                item.removeEventListener('abort', onItemAbort);
            }
        },
    };
}

async function ensureLocalModelReady(
    model: LocalTranslationModelId,
    signal: AbortSignal | undefined,
    generation: number,
    lifetime: AbortSignal,
    unavailableModels?: Set<LocalTranslationModelId>,
): Promise<number> {
    if (unavailableModels?.has(model)) throw new Error('LOCAL_TRANSLATION_NOT_DOWNLOADED');
    const cachedUpdatedAt = readyModels.get(model);
    if (cachedUpdatedAt !== undefined) return cachedUpdatedAt;
    if (typeof downloads.isModelReady === 'function') {
        const linked = linkAbortSignals(lifetime, signal);
        let fastResult: {ready: boolean; updatedAt?: number};
        try {
            fastResult = await raceWithAbort(
                Promise.resolve().then(() => downloads.isModelReady!(model)),
                linked.signal,
            );
        } finally {
            linked.cleanup();
        }
        if (!fastResult.ready) {
            unavailableModels?.add(model);
            throw new Error('LOCAL_TRANSLATION_NOT_DOWNLOADED');
        }
        const updatedAt = fastResult.updatedAt ?? Date.now();
        readyModels.set(model, updatedAt);
        return updatedAt;
    }
    const state = await readStatus(signal, lifetime);
    if (generation !== cancellationGeneration) throw createAbortError();
    syncReadyModels(state);
    const modelState = state.tasks.find((task) => task.model === model);
    if (modelState?.phase !== 'ready') {
        unavailableModels?.add(model);
        throw new Error('LOCAL_TRANSLATION_NOT_DOWNLOADED');
    }
    return modelState.updatedAt;
}

function isModelUnavailableError(error: unknown): boolean {
    return error instanceof Error
        && ['LOCAL_TRANSLATION_NOT_DOWNLOADED', 'LOCAL_TRANSLATION_INTEGRITY'].includes(error.message);
}

function handleModelUnavailableError(
    error: unknown,
    model: LocalTranslationModelId,
    updatedAt: number,
    generation: number,
    signal: AbortSignal | undefined,
    unavailableModels?: Set<LocalTranslationModelId>,
): void {
    if (isModelUnavailableError(error) && generation === cancellationGeneration && !signal?.aborted) {
        readyModels.delete(model);
        unavailableModels?.add(model);
        terminateWorker();
        // 状态复验不能阻塞请求取消；迟到结果需在管理器内校验原状态版本。
        void downloads.reconcileUnavailable(model, updatedAt, (error as Error).message === 'LOCAL_TRANSLATION_INTEGRITY' ? 'integrity' : 'missing').catch(() => undefined);
    }
}

async function runLocalTranslationItem(
    request: LocalTranslationRequest,
    signal: AbortSignal | undefined,
    generation: number,
    lifetime: AbortSignal,
    onModelLoad?: (ms: number) => void,
    unavailableModels?: Set<LocalTranslationModelId>,
): Promise<string> {
    if (generation !== cancellationGeneration || signal?.aborted) throw createAbortError();
    const meta = resolveBatchEntryMeta(request);
    if (meta.kind === 'direct') return meta.value;
    const {model, sourceLanguage, targetLanguage} = meta;
    const updatedAt = await ensureLocalModelReady(model, signal, generation, lifetime, unavailableModels);
    try {
        const response = await requestWorker({
            type: 'translate', model, text: request.text, sourceLanguage, targetLanguage,
            ...(request.format ? {format: request.format} : {}),
            ...(request.priority ? {priority: request.priority} : {}),
        }, TRANSLATION_TIMEOUT_MS, signal);
        if (generation !== cancellationGeneration || signal?.aborted) throw createAbortError();
        const text = modelResult(response, '本地翻译未返回有效译文');
        if (response.loadMs !== undefined) onModelLoad?.(response.loadMs);
        return text;
    } catch (error) {
        handleModelUnavailableError(error, model, updatedAt, generation, signal, unavailableModels);
        throw error;
    }
}

function canPackEntries(anchor: PackableBatchEntry, candidate: PackableBatchEntry, currentChars: number): boolean {
    const isHunyuan = getLocalTranslationModel(anchor.model).engine === 'hunyuan';
    if (candidate.model !== anchor.model
        || candidate.sourceLanguage !== anchor.sourceLanguage
        || candidate.targetLanguage !== anchor.targetLanguage
        || candidate.item.format !== anchor.item.format
        || candidate.item.priority !== anchor.item.priority
        || candidate.item.text.startsWith(PACKED_LOCAL_BATCH_PREFIX)) {
        return false;
    }
    if (isHunyuan && currentChars + candidate.item.text.length > HUNYUAN_PACKED_BATCH_MAX_CHARS) return false;
    return true;
}

export async function translateLocalText(
    request: LocalTranslationRequest,
    signal?: AbortSignal,
    onModelLoad?: (ms: number) => void,
): Promise<string> {
    if (signal?.aborted) throw createAbortError();
    const generation = cancellationGeneration;
    const lifetime = translationLifetime.signal;
    activeTranslations++;
    clearIdleDispose();
    // 全文预取可以让位给手动悬停、划词、设置试译和字幕。只在模型拥有者处调度，保留热会话。
    const queued = runInTranslationQueue(
        () => runLocalTranslationItem(request, signal, generation, lifetime, onModelLoad),
        signal,
        request.priority ?? 'interactive',
    ).finally(() => {
        activeTranslations--;
        scheduleIdleDispose();
    });
    return raceWithAbort(queued, signal);
}

/** 按子批（packed run 或单条）分别进出串行队列：连续同模型同语言项打包发往 Worker（含协作取消），子批间让位给 priority: 'interactive' 请求避免饥饿。 */
export async function translateLocalBatch(
    requests: readonly LocalTranslationBatchItem[],
    options: LocalTranslationBatchOptions = {},
): Promise<LocalTranslationBatchItemResult[]> {
    const batchSignal = options.signal;
    if (batchSignal?.aborted) throw createAbortError();
    if (requests.length === 0) return [];
    const generation = cancellationGeneration;
    const lifetime = translationLifetime.signal;
    const queuePriority = options.priority
        ?? (requests.some((item) => item.priority === 'interactive') ? 'interactive' : 'batch');
    activeTranslations++;
    clearIdleDispose();
    const runBatch = async (): Promise<LocalTranslationBatchItemResult[]> => {
        const results = new Array<LocalTranslationBatchItemResult>(requests.length);
        const unavailableModels = new Set<LocalTranslationModelId>();
        const recordItemError = (index: number, item: LocalTranslationBatchItem, error: unknown) => {
            const idField = item.id !== undefined ? {id: item.id} : {};
            if (item.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
                results[index] = {index, ...idField, success: false, cancelled: true, error: '本地翻译请求已取消'};
            } else {
                results[index] = {
                    index,
                    ...idField,
                    success: false,
                    error: error instanceof Error ? error.message : String(error),
                };
            }
        };
        const runSingleEntry = async (index: number, item: LocalTranslationBatchItem) => {
            const idField = item.id !== undefined ? {id: item.id} : {};
            if (item.signal?.aborted) {
                results[index] = {index, ...idField, success: false, cancelled: true, error: '本地翻译请求已取消'};
                return;
            }
            const linked = linkAbortSignals(batchSignal, item.signal);
            let itemLoadMs: number | undefined;
            try {
                const result = await runLocalTranslationItem(
                    item,
                    linked.signal,
                    generation,
                    lifetime,
                    (ms) => {
                        itemLoadMs = ms;
                        options.onModelLoad?.(ms);
                    },
                    unavailableModels,
                );
                results[index] = {
                    index,
                    ...idField,
                    success: true,
                    result,
                    ...(itemLoadMs !== undefined ? {loadMs: itemLoadMs} : {}),
                };
            } catch (error) {
                if (generation !== cancellationGeneration || batchSignal?.aborted) throw createAbortError();
                recordItemError(index, item, error);
            } finally {
                linked.cleanup();
            }
        };
        let index = 0;
        while (index < requests.length) {
            if (generation !== cancellationGeneration || batchSignal?.aborted) throw createAbortError();
            const item = requests[index]!;
            const idField = item.id !== undefined ? {id: item.id} : {};
            if (item.signal?.aborted) {
                results[index] = {index, ...idField, success: false, cancelled: true, error: '本地翻译请求已取消'};
                index += 1;
                continue;
            }
            const meta = resolveBatchEntryMeta(item);
            if (meta.kind === 'direct' || item.text.startsWith(PACKED_LOCAL_BATCH_PREFIX)) {
                await runInTranslationQueue(
                    () => runSingleEntry(index, item),
                    batchSignal,
                    queuePriority,
                );
                index += 1;
                continue;
            }
            const anchor: PackableBatchEntry = {index, id: item.id, item, ...meta};
            const maxItems = getLocalTranslationModel(anchor.model).engine === 'hunyuan'
                ? HUNYUAN_PACKED_BATCH_MAX_ITEMS
                : OPUS_PACKED_BATCH_MAX_ITEMS;
            const run: PackableBatchEntry[] = [anchor];
            let totalChars = item.text.length;
            let cursor = index + 1;
            while (cursor < requests.length && run.length < maxItems) {
                const next = requests[cursor]!;
                if (next.signal?.aborted) break;
                const nextMeta = resolveBatchEntryMeta(next);
                if (nextMeta.kind === 'direct') break;
                const candidate: PackableBatchEntry = {index: cursor, id: next.id, item: next, ...nextMeta};
                if (!canPackEntries(anchor, candidate, totalChars)) break;
                run.push(candidate);
                totalChars += next.text.length;
                cursor += 1;
            }
            if (run.length === 1) {
                await runInTranslationQueue(
                    () => runSingleEntry(index, item),
                    batchSignal,
                    queuePriority,
                );
                index += 1;
                continue;
            }
            await runInTranslationQueue(async () => {
                if (generation !== cancellationGeneration || batchSignal?.aborted) throw createAbortError();
                const linkedRun = linkPackedRunSignals(batchSignal, run.map((entry) => entry.item.signal));
                let updatedAt = 0;
                try {
                    updatedAt = await ensureLocalModelReady(anchor.model, linkedRun.signal, generation, lifetime, unavailableModels);
                    const response = await requestWorker({
                        type: 'translate',
                        model: anchor.model,
                        text: PACKED_LOCAL_BATCH_PREFIX + JSON.stringify(run.map(entry => entry.item.text)),
                        sourceLanguage: anchor.sourceLanguage,
                        targetLanguage: anchor.targetLanguage,
                        ...(anchor.item.format ? {format: anchor.item.format} : {}),
                        ...(anchor.item.priority ? {priority: anchor.item.priority} : {}),
                    }, TRANSLATION_TIMEOUT_MS, linkedRun.signal);
                    if (generation !== cancellationGeneration || batchSignal?.aborted) throw createAbortError();
                    const decoded = parsePackedBatchResult(response.result, run.length);
                    if (decoded) {
                        if (response.loadMs !== undefined) options.onModelLoad?.(response.loadMs);
                        run.forEach((entry, offset) => {
                            const entryId = entry.id !== undefined ? {id: entry.id} : {};
                            if (entry.item.signal?.aborted) {
                                results[entry.index] = {index: entry.index, ...entryId, success: false, cancelled: true, error: '本地翻译请求已取消'};
                                return;
                            }
                            results[entry.index] = {
                                index: entry.index,
                                ...entryId,
                                success: true,
                                result: decoded[offset]!,
                                ...(offset === 0 && response.loadMs !== undefined ? {loadMs: response.loadMs} : {}),
                            };
                        });
                    } else {
                        for (const entry of run) await runSingleEntry(entry.index, entry.item);
                    }
                } catch (error) {
                    handleModelUnavailableError(error, anchor.model, updatedAt, generation, linkedRun.signal, unavailableModels);
                    if (generation !== cancellationGeneration || batchSignal?.aborted) throw createAbortError();
                    if (linkedRun.allItemsAborted()) {
                        for (const entry of run) recordItemError(entry.index, entry.item, error);
                    } else if (isModelUnavailableError(error)) {
                        for (const entry of run) recordItemError(entry.index, entry.item, error);
                    } else {
                        for (const entry of run) await runSingleEntry(entry.index, entry.item);
                    }
                } finally {
                    linkedRun.cleanup();
                }
            }, batchSignal, queuePriority);
            index = cursor;
        }
        return results;
    };
    const queued = runBatch().finally(() => {
        activeTranslations--;
        scheduleIdleDispose();
    });
    return raceWithAbort(queued, batchSignal);
}

export async function prepareLocalTranslationModel(
    modelValue: unknown,
    options?: LocalTranslationDownloadOptions,
): Promise<LocalTranslationDownloadSnapshot> {
    const state = await (options?.preference || options?.mirrorUrl ? downloads.start(modelValue, options) : downloads.start(modelValue));
    syncReadyModels(state);
    return state;
}

export async function getLocalTranslationModelStatus(): Promise<{
    models: Array<{model: LocalTranslationModelId; downloaded: boolean; downloadSizeMb: number}>;
} & LocalTranslationDownloadSnapshot> {
    const state = await downloads.status();
    syncReadyModels(state);
    return {
        ...state,
        models: LOCAL_TRANSLATION_MODELS.map((item) => ({
            model: item.value,
            downloaded: state.tasks.some((task) => task.model === item.value && task.phase === 'ready'),
            downloadSizeMb: item.downloadSizeMb,
        })),
    };
}

export async function removeLocalTranslationModel(modelValue: unknown): Promise<void> {
    const state = await downloads.remove(modelValue);
    if (state) syncReadyModels(state);
    else readyModels.clear();
}

export async function pauseLocalTranslationModelDownload(modelValue: unknown): Promise<LocalTranslationDownloadSnapshot> {
    const state = await downloads.pause(modelValue);
    syncReadyModels(state);
    return state;
}

export function disposeLocalTranslationWorker(): void {
    cancellationGeneration++;
    readyModels.clear();
    const previousLifetime = translationLifetime;
    translationLifetime = new AbortController();
    previousLifetime.abort();
    clearIdleDispose();
    terminateWorker(createAbortError());
}
