/**
 * @file src/features/local-translation/offscreen/translation.ts
 *
 * 文件职责：在 Offscreen Document 中管理本地翻译 Worker、模型缓存和请求取消。
 * 主要内容：串行复用模型 Worker，排队和模型状态读取期间可取消并释放请求；在途请求取消先立即拒绝调用方并向 Worker 发送协作取消，在宽限期内完成排空即可保留热模型，超时或显式释放才终止实例；按设备内存保温并保护仍有效的任务，显式释放使旧代状态等待和队列失效；按模型切换时终止旧实例，隔离旧实例的迟到错误，并提供下载、状态、清除和文本翻译能力。
 * 模块边界：Worker 回复先经 feature 公共协议校验，不读取配置、不访问宿主网页 DOM；模型目录和语言码解析由 core 负责。
 */
import {createLocalInferenceBudget, withLocalInferenceBudget} from '@/src/shared/onnx/resources';
import {localModelIdleMs, sharedLocalModelResidency} from '@/src/shared/onnx/modelResidency';
import {createWorkerAbortError, resolveExtensionAssetUrl, toWorkerError} from '@/src/shared/onnx/workerHelpers';
import {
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

let translationWorker: Worker | null = null;
let workerGeneration = 0;
let translationWorkerModel: LocalTranslationModelId | '' = '';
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
        if (translationWorkerModel === model) {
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
    if (translationWorker && translationWorkerModel && translationWorkerModel !== requestedModel) {
        terminateWorker(new Error('本地翻译模型已切换'));
    }

    const worker = getWorker();
    if (signal?.aborted) {
        terminateWorker();
        return Promise.reject(createAbortError());
    }
    translationWorkerModel = requestedModel;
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
            pending.drainTimer = window.setTimeout(() => {
                terminateWorker(createAbortError());
            }, CANCEL_DRAIN_TIMEOUT_MS);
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
    const run = async (): Promise<string> => {
        if (generation !== cancellationGeneration || signal?.aborted) throw createAbortError();
        if (typeof request.text !== 'string' || !request.text.trim()) return request.text || '';
        const model = normalizeLocalTranslationModel(request.model);
        const detectionText = typeof request.sourceLanguageDetectionText === 'string'
            && request.sourceLanguageDetectionText.trim() ? request.sourceLanguageDetectionText : request.text;
        const sourceLanguage = resolveLocalTranslationLanguageCode(model, request.sourceLanguage, detectionText);
        const targetLanguage = resolveLocalTranslationLanguageCode(model, request.targetLanguage);
        if (sourceLanguage === targetLanguage) return request.text;
        const cachedUpdatedAt = readyModels.get(model);
        let updatedAt: number;
        if (cachedUpdatedAt !== undefined) {
            updatedAt = cachedUpdatedAt;
        } else {
            const state = await readStatus(signal, lifetime);
            if (generation !== cancellationGeneration) throw createAbortError();
            syncReadyModels(state);
            const modelState = state.tasks.find((task) => task.model === model);
            if (modelState?.phase !== 'ready') {
                throw new Error('LOCAL_TRANSLATION_NOT_DOWNLOADED');
            }
            updatedAt = modelState.updatedAt;
        }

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
            if (error instanceof Error && ['LOCAL_TRANSLATION_NOT_DOWNLOADED', 'LOCAL_TRANSLATION_INTEGRITY'].includes(error.message)
                && generation === cancellationGeneration && !signal?.aborted) {
                readyModels.delete(model);
                terminateWorker();
                // 状态复验不能阻塞请求取消；迟到结果需在管理器内校验原状态版本。
                void downloads.reconcileUnavailable(model, updatedAt, error.message === 'LOCAL_TRANSLATION_INTEGRITY' ? 'integrity' : 'missing').catch(() => undefined);
            }
            throw error;
        }
    };
    // 全文预取可以让位给手动悬停、划词、设置试译和字幕。只在模型拥有者处调度，保留热会话。
    const queued = runInTranslationQueue(run, signal, request.priority ?? 'interactive').finally(() => {
        activeTranslations--;
        scheduleIdleDispose();
    });
    if (!signal) return queued;
    return new Promise<string>((resolve, reject) => {
        let settled = false;
        const finish = (callback: () => void) => {
            if (settled) return;
            settled = true;
            signal.removeEventListener('abort', onAbort);
            callback();
        };
        const onAbort = () => finish(() => reject(createAbortError()));
        signal.addEventListener('abort', onAbort, {once: true});
        void queued.then(
            (value) => finish(() => resolve(value)),
            (error) => finish(() => reject(error)),
        );
    });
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
