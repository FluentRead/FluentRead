/**
 * @file src/features/document-translation/services/pdfLayoutWorkerPool.ts
 * 文件职责：为 PDF 页面的纯计算版面分析与内容流剥离提供有界 4-Worker 并行池与主线程透明回退。
 * 主要内容：按硬件核数限制并行度上限为 min(4, hardwareConcurrency)，支持请求排队、AbortSignal 取消、Worker 故障单次主线程透明回退及统一回收；并导出纯消息分派器供专用 Worker 复用。
 * 模块边界：仅承担可序列化 PDF 纯计算任务分派与协议封装，不直接加载 PDF.js、不访问 DOM 或网络。
 */
import {analyzePdfPageLayout} from '../core/pdfLayoutAnalysis';
import {stripPdfContentText, type StripPdfContentOptions, type StripPdfContentResult} from '../core/pdfContentStrip';

export const PDF_LAYOUT_MAX_WORKERS = 4;
export const PDF_PARSE_PREFETCH_WINDOW = 4;

export type PdfLayoutWorkerInput = Parameters<typeof analyzePdfPageLayout>[0];
export type PdfPageLayoutResult = ReturnType<typeof analyzePdfPageLayout>;

export interface PdfStripWorkerInput {
    readonly bytes: Uint8Array;
    readonly options: Omit<StripPdfContentOptions, 'resolveForm'>;
}

export type PdfComputeWorkerRequest =
    | {readonly id: number; readonly kind: 'layout'; readonly payload: PdfLayoutWorkerInput}
    | {readonly id: number; readonly kind: 'strip'; readonly payload: PdfStripWorkerInput};

export type PdfComputeWorkerResponse =
    | {readonly id: number; readonly ok: true; readonly result: PdfPageLayoutResult | StripPdfContentResult}
    | {readonly id: number; readonly ok: false; readonly error: string};

export interface PdfWorkerPort {
    onmessage: ((event: MessageEvent<PdfComputeWorkerResponse>) => void) | null;
    onerror: ((event: {message?: string}) => void) | null;
    postMessage(message: PdfComputeWorkerRequest, transfer?: Transferable[]): void;
    terminate(): void;
}

export interface PdfComputeWorkerPool {
    readonly size: number;
    runLayout(input: PdfLayoutWorkerInput, signal?: AbortSignal): Promise<PdfPageLayoutResult>;
    runStrip(input: PdfStripWorkerInput, signal?: AbortSignal): Promise<StripPdfContentResult>;
    dispose(): void;
}

export interface PdfComputeWorkerPoolOptions {
    readonly maxWorkers?: number;
    readonly createWorker?: () => PdfWorkerPort;
}

/** 计算 PDF 版面与内容流 Worker 池上限：严格收敛在 [1, 4] 之间。 */
export function resolvePdfLayoutWorkerCount(
    cores: number = globalThis.navigator?.hardwareConcurrency ?? 1,
    maxWorkers: number = PDF_LAYOUT_MAX_WORKERS,
): number {
    const validCores = Number.isFinite(cores) && cores >= 1 ? Math.floor(cores) : 1;
    const validCap = Number.isFinite(maxWorkers) && maxWorkers >= 1 ? Math.floor(maxWorkers) : 1;
    return Math.min(PDF_LAYOUT_MAX_WORKERS, validCap, validCores);
}

/** 在 Worker 或主线程执行单次 PDF 纯计算任务并生成统一响应。 */
export function handlePdfComputeWorkerRequest(request: PdfComputeWorkerRequest): PdfComputeWorkerResponse {
    try {
        if (request.kind === 'layout') {
            return {id: request.id, ok: true, result: analyzePdfPageLayout(request.payload)};
        }
        return {id: request.id, ok: true, result: stripPdfContentText(request.payload.bytes, request.payload.options)};
    } catch (error) {
        return {
            id: request.id,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
        };
    }
}

function resolvePdfLayoutWorkerUrl(): string {
    const runtime = (globalThis as {chrome?: {runtime?: {getURL?: (path: string) => string}}}).chrome?.runtime;
    if (typeof runtime?.getURL === 'function') {
        return runtime.getURL('pdfLayoutWorker.js');
    }
    return new URL('pdfLayoutWorker.js', window.location?.href || 'http://localhost/').href;
}

function defaultCreatePdfWorker(): PdfWorkerPort | null {
    if (typeof Worker === 'undefined' || typeof window === 'undefined') return null;
    try {
        return new Worker(resolvePdfLayoutWorkerUrl(), {type: 'module'}) as unknown as PdfWorkerPort;
    } catch {
        return null;
    }
}

interface WorkerSlot {
    readonly worker: PdfWorkerPort;
    busy: boolean;
    activeId: number | null;
}

interface QueuedTask {
    readonly id: number;
    readonly request: PdfComputeWorkerRequest;
    readonly transfer: Transferable[];
    readonly signal?: AbortSignal;
    readonly onAbort?: () => void;
    readonly fallback: () => PdfPageLayoutResult | StripPdfContentResult;
    readonly resolve: (value: PdfPageLayoutResult | StripPdfContentResult) => void;
    readonly reject: (error: unknown) => void;
}

/**
 * 创建有界 PDF 纯计算 Worker 池（最多 4 个 Worker）。
 * 在 Node/Vitest 或受限 CSP 无法创建 Worker 时自动透明回退主线程执行，不改变任何计算语义。
 */
export function createPdfComputeWorkerPool(options: PdfComputeWorkerPoolOptions = {}): PdfComputeWorkerPool {
    const targetCount = resolvePdfLayoutWorkerCount(
        globalThis.navigator?.hardwareConcurrency ?? 1,
        options.maxWorkers ?? PDF_LAYOUT_MAX_WORKERS,
    );
    const slots: WorkerSlot[] = [];
    const inflight = new Map<number, {slot: WorkerSlot; task: QueuedTask}>();
    const queue: QueuedTask[] = [];
    let nextId = 1;
    let disposed = false;

    const cleanupTask = (task: QueuedTask) => {
        if (task.signal && task.onAbort) task.signal.removeEventListener('abort', task.onAbort);
    };

    const settleFallback = (task: QueuedTask) => {
        cleanupTask(task);
        try { task.resolve(task.fallback()); }
        catch (fallbackError) { task.reject(fallbackError); }
    };

    const dispatch = () => {
        for (const slot of slots) {
            if (slot.busy) continue;
            const task = queue.shift();
            if (!task) return;
            slot.busy = true;
            slot.activeId = task.id;
            inflight.set(task.id, {slot, task});
            try {
                slot.worker.postMessage(task.request, task.transfer);
            } catch {
                inflight.delete(task.id);
                slot.busy = false;
                slot.activeId = null;
                settleFallback(task);
            }
        }
    };

    const factory = options.createWorker ?? defaultCreatePdfWorker;
    for (let index = 0; index < targetCount; index += 1) {
        let worker: PdfWorkerPort | null = null;
        try {
            worker = factory();
        } catch {
            worker = null;
        }
        if (!worker) break;
        const slot: WorkerSlot = {worker, busy: false, activeId: null};
        worker.onmessage = (event) => {
            const response = event.data;
            const active = inflight.get(response.id);
            if (!active) return;
            inflight.delete(response.id);
            slot.busy = false;
            slot.activeId = null;
            cleanupTask(active.task);
            if (response.ok) active.task.resolve(response.result);
            else active.task.reject(new Error(response.error));
            dispatch();
        };
        worker.onerror = () => {
            const active = slot.activeId !== null ? inflight.get(slot.activeId) : undefined;
            if (active) {
                inflight.delete(active.task.id);
                settleFallback(active.task);
            }
            slot.busy = false;
            slot.activeId = null;
            dispatch();
        };
        slots.push(slot);
    }

    const submit = <T extends PdfPageLayoutResult | StripPdfContentResult>(
        kind: 'layout' | 'strip',
        payload: PdfLayoutWorkerInput | PdfStripWorkerInput,
        fallback: () => T,
        signal?: AbortSignal,
    ): Promise<T> => {
        if (signal?.aborted) {
            return Promise.reject(new DOMException('PDF 计算任务已取消', 'AbortError'));
        }
        if (disposed || slots.length === 0) {
            return Promise.resolve().then(fallback);
        }
        const id = nextId++;
        const request = (kind === 'layout'
            ? {id, kind: 'layout', payload: payload as PdfLayoutWorkerInput}
            : {id, kind: 'strip', payload: payload as PdfStripWorkerInput}) as PdfComputeWorkerRequest;
        return new Promise<T>((resolve, reject) => {
            let task!: QueuedTask;
            const onAbort = () => {
                const queueIndex = queue.indexOf(task);
                if (queueIndex >= 0) {
                    queue.splice(queueIndex, 1);
                    cleanupTask(task);
                    reject(new DOMException('PDF 计算任务已取消', 'AbortError'));
                }
            };
            task = {
                id,
                request,
                transfer: [],
                signal,
                onAbort: signal ? onAbort : undefined,
                fallback,
                resolve: resolve as (value: PdfPageLayoutResult | StripPdfContentResult) => void,
                reject,
            };
            signal?.addEventListener('abort', onAbort, {once: true});
            queue.push(task);
            dispatch();
        });
    };

    return {
        get size() {
            return slots.length;
        },
        runLayout(input, signal) {
            return submit('layout', input, () => analyzePdfPageLayout(input), signal);
        },
        runStrip(input, signal) {
            return submit('strip', input, () => stripPdfContentText(input.bytes, input.options), signal);
        },
        dispose() {
            if (disposed) return;
            disposed = true;
            const cancelError = new DOMException('PDF 计算池已释放', 'AbortError');
            while (queue.length > 0) {
                const task = queue.shift()!;
                cleanupTask(task);
                task.reject(cancelError);
            }
            for (const {task} of inflight.values()) {
                cleanupTask(task);
                task.reject(cancelError);
            }
            inflight.clear();
            for (const slot of slots) {
                slot.worker.onmessage = null;
                slot.worker.onerror = null;
                slot.worker.terminate();
            }
            slots.length = 0;
        },
    };
}
