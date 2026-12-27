/**
 * @file src/features/document-translation/services/pdfLayoutWorkerPool.ts
 * 文件职责：为 PDF 页面的纯计算版面分析与内容流剥离提供有界 4-Worker 并行池与主线程透明回退。
 * 主要内容：按硬件核数限制并行度上限为 min(4, hardwareConcurrency)，支持请求排队、AbortSignal 取消、Worker 故障单次主线程透明回退及统一回收；并导出纯消息分派器供专用 Worker 复用。
 * 模块边界：仅承担可序列化 PDF 纯计算任务分派与协议封装，不直接加载 PDF.js、不访问 DOM 或网络。
 */
import {analyzePdfPageLayout} from '../core/pdfLayoutAnalysis';
import {
    stripPdfContentStreamBatch,
    stripPdfContentText,
    type PdfStripBatchOptions,
    type PdfStripRegionRequest,
    type StripPdfContentBatchResult,
    type StripPdfContentOptions,
    type StripPdfContentResult,
} from '../core/pdfContentStrip';
import {
    extractVerticalFigureLabels,
    type VerticalTextSourceItem,
    type VerticalTextSourceStyle,
} from '../core/pdfFigureText';
import type {PdfGraphicsShape, PdfLayoutAtom, PdfLayoutBlock, Rectangle} from '../core/pdfLayoutGeometry';
import {classifyPdfPage, type PdfPageClassificationResult} from '../core/pdfPageClassifier';
import {detectPdfScanGraphicsSync, type PdfScanGraphic, type PdfScanPixels} from '../core/pdfScanGraphics';
import type {PdfPreservedRegion} from '../core/document';

export const PDF_LAYOUT_MAX_WORKERS = 4;
export const PDF_PARSE_PREFETCH_WINDOW = 4;
const DEFAULT_MAX_LAYOUT_BOUNDARIES = 2048;

export type PdfLayoutWorkerInput = Parameters<typeof analyzePdfPageLayout>[0];
export type PdfPageLayoutResult = ReturnType<typeof analyzePdfPageLayout>;

export interface PdfStripWorkerInput {
    readonly bytes: Uint8Array;
    readonly options: Omit<StripPdfContentOptions, 'resolveForm'>;
    /** 仅当调用方放弃 bytes 缓冲所有权且 bytes 占据完整底层 ArrayBuffer 时设为 true 以零拷贝移交。 */
    readonly transferBytes?: boolean;
}

export interface PdfStripBatchWorkerInput {
    readonly bytes: Uint8Array;
    readonly regions: readonly PdfStripRegionRequest[];
    readonly options: Omit<PdfStripBatchOptions, 'resolveForm'>;
    /** 仅当调用方放弃 bytes 缓冲所有权且 bytes 占据完整底层 ArrayBuffer 时设为 true 以零拷贝移交。 */
    readonly transferBytes?: boolean;
}

export interface PdfPageVerticalTextInput {
    readonly items: readonly VerticalTextSourceItem[];
    readonly styles: Record<string, VerticalTextSourceStyle>;
    readonly transform: number[];
    readonly bodyBlocks?: readonly Rectangle[];
}

export interface PdfPagePipelineWorkerInput {
    readonly atoms: readonly PdfLayoutAtom[];
    readonly rawAtoms: readonly PdfLayoutAtom[];
    readonly graphics: readonly PdfGraphicsShape[];
    readonly width: number;
    readonly height: number;
    readonly maxLayoutBoundaries?: number;
    readonly verticalText?: PdfPageVerticalTextInput;
}

export interface PdfPagePipelineResult {
    readonly blocks: PdfLayoutBlock[];
    readonly preservedRegions: PdfPreservedRegion[];
    readonly layoutBoundaries: PdfGraphicsShape[];
    readonly classification: PdfPageClassificationResult;
}

export interface PdfScanGraphicsWorkerInput {
    readonly pixels: PdfScanPixels;
    readonly pointsPerPixel: number;
    readonly transferPixels?: boolean;
}

export type PdfComputeTaskResult =
    | PdfPageLayoutResult
    | StripPdfContentResult
    | StripPdfContentBatchResult
    | PdfPagePipelineResult
    | PdfScanGraphic[];

export type PdfComputeWorkerRequest =
    | {readonly id: number; readonly kind: 'layout'; readonly payload: PdfLayoutWorkerInput}
    | {readonly id: number; readonly kind: 'strip'; readonly payload: PdfStripWorkerInput}
    | {readonly id: number; readonly kind: 'stripBatch'; readonly payload: PdfStripBatchWorkerInput}
    | {readonly id: number; readonly kind: 'pagePipeline'; readonly payload: PdfPagePipelineWorkerInput}
    | {readonly id: number; readonly kind: 'scanGraphics'; readonly payload: PdfScanGraphicsWorkerInput};

export type PdfComputeWorkerResponse =
    | {readonly id: number; readonly ok: true; readonly result: PdfComputeTaskResult}
    | {readonly id: number; readonly ok: false; readonly error: string};

export interface PdfWorkerPort {
    onmessage: ((event: MessageEvent<PdfComputeWorkerResponse>) => void) | null;
    onerror: ((event: {message?: string}) => void) | null;
    postMessage(message: PdfComputeWorkerRequest, transfer?: Transferable[]): void;
    terminate(): void;
}

export interface PdfComputeTaskOptions {
    readonly priorityKey?: number | string;
    readonly prioritize?: boolean;
}

export interface PdfComputeWorkerPool {
    readonly size: number;
    runLayout(input: PdfLayoutWorkerInput, signal?: AbortSignal, options?: PdfComputeTaskOptions): Promise<PdfPageLayoutResult>;
    runStrip(input: PdfStripWorkerInput, signal?: AbortSignal, options?: PdfComputeTaskOptions): Promise<StripPdfContentResult>;
    runStripBatch(input: PdfStripBatchWorkerInput, signal?: AbortSignal, options?: PdfComputeTaskOptions): Promise<StripPdfContentBatchResult>;
    runPagePipeline(input: PdfPagePipelineWorkerInput, signal?: AbortSignal, options?: PdfComputeTaskOptions): Promise<PdfPagePipelineResult>;
    runScanGraphics(input: PdfScanGraphicsWorkerInput, signal?: AbortSignal, options?: PdfComputeTaskOptions): Promise<PdfScanGraphic[]>;
    promote(priorityKey: number | string): void;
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

/** 执行纯页面几何管线：版面分析 → 可选竖排图内标注提取 → 页面分类 → 分隔边界裁剪。 */
export function runPdfPagePipelineTask(input: PdfPagePipelineWorkerInput): PdfPagePipelineResult {
    const {blocks: horizontalBlocks, preservedRegions} = analyzePdfPageLayout({
        atoms: input.atoms,
        graphics: input.graphics,
        width: input.width,
        height: input.height,
    });
    const verticalFigureBlocks = input.verticalText
        ? extractVerticalFigureLabels(
            input.verticalText.items,
            input.verticalText.styles,
            {width: input.width, height: input.height, transform: input.verticalText.transform},
            preservedRegions.filter(region => region.kind === 'figure'),
            input.graphics,
            input.verticalText.bodyBlocks ?? horizontalBlocks,
        )
        : [];
    const blocks = verticalFigureBlocks.length
        ? [
            ...horizontalBlocks,
            ...verticalFigureBlocks.map((block, offset) => ({...block, readingOrder: horizontalBlocks.length + offset})),
        ]
        : horizontalBlocks;
    const classification = classifyPdfPage({
        atoms: input.rawAtoms,
        blocks,
        graphics: input.graphics,
        width: input.width,
        height: input.height,
    });
    const boundaryCap = input.maxLayoutBoundaries ?? DEFAULT_MAX_LAYOUT_BOUNDARIES;
    const layoutBoundaries = input.graphics
        .filter(shape => shape.kind === 'path' && (shape.width >= 12 && shape.height <= 5 || shape.height >= 12 && shape.width <= 5))
        .slice(0, boundaryCap);
    return {blocks, preservedRegions, layoutBoundaries, classification};
}

/** 在 Worker 或主线程执行单次 PDF 纯计算任务并生成统一响应。 */
export function handlePdfComputeWorkerRequest(request: PdfComputeWorkerRequest): PdfComputeWorkerResponse {
    try {
        if (request.kind === 'layout') {
            return {id: request.id, ok: true, result: analyzePdfPageLayout(request.payload)};
        }
        if (request.kind === 'strip') {
            return {id: request.id, ok: true, result: stripPdfContentText(request.payload.bytes, request.payload.options)};
        }
        if (request.kind === 'stripBatch') {
            return {id: request.id, ok: true, result: stripPdfContentStreamBatch(request.payload.bytes, request.payload.regions, request.payload.options)};
        }
        if (request.kind === 'pagePipeline') {
            return {id: request.id, ok: true, result: runPdfPagePipelineTask(request.payload)};
        }
        return {id: request.id, ok: true, result: detectPdfScanGraphicsSync(request.payload.pixels, request.payload.pointsPerPixel)};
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

function prepareOwnedBytes(bytes: Uint8Array, transferBytes?: boolean): {
    owned: Uint8Array;
    transfer: Transferable[];
    callerBufferTransferred: boolean;
} {
    const isFullBuffer = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength;
    if (transferBytes === true && isFullBuffer) {
        return {owned: bytes, transfer: [bytes.buffer], callerBufferTransferred: true};
    }
    // 切片视图或调用方保留所有权时复制为独立完整 ArrayBuffer 再移交，避免意外 detach 调用方缓冲。
    const owned = bytes.slice();
    return {owned, transfer: [owned.buffer], callerBufferTransferred: false};
}

interface WorkerSlot {
    readonly worker: PdfWorkerPort;
    busy: boolean;
    activeId: number | null;
}

interface QueuedTask {
    readonly id: number;
    readonly priorityKey?: number | string;
    readonly request: PdfComputeWorkerRequest;
    readonly transfer: Transferable[];
    readonly callerBufferTransferred: boolean;
    readonly originalByteLength: number;
    readonly signal?: AbortSignal;
    readonly onAbort?: () => void;
    readonly fallback: () => PdfComputeTaskResult;
    readonly resolve: (value: PdfComputeTaskResult) => void;
    readonly reject: (error: unknown) => void;
}

/**
 * 创建有界 PDF 纯计算 Worker 池（最多 4 个 Worker，按并发需求惰性启动）。
 * 在 Node/Vitest 或受限 CSP 无法创建 Worker 时自动透明回退主线程执行，不改变任何计算语义。
 */
export function createPdfComputeWorkerPool(options: PdfComputeWorkerPoolOptions = {}): PdfComputeWorkerPool {
    const targetCount = resolvePdfLayoutWorkerCount(
        globalThis.navigator?.hardwareConcurrency ?? 1,
        options.maxWorkers ?? PDF_LAYOUT_MAX_WORKERS,
    );
    const factory = options.createWorker ?? defaultCreatePdfWorker;
    const slots: WorkerSlot[] = [];
    const inflight = new Map<number, {slot: WorkerSlot; task: QueuedTask}>();
    const queue: QueuedTask[] = [];
    let nextId = 1;
    let disposed = false;
    let spawnExhausted = false;
    let runtimeWorkerErrors = 0;
    const MAX_RUNTIME_WORKER_ERRORS = 3;

    const cleanupTask = (task: QueuedTask) => {
        if (task.signal && task.onAbort) task.signal.removeEventListener('abort', task.onAbort);
    };

    const terminateSlot = (slot: WorkerSlot) => {
        slot.busy = false;
        slot.activeId = null;
        slot.worker.onmessage = null;
        slot.worker.onerror = null;
        slot.worker.terminate();
        const slotIndex = slots.indexOf(slot);
        if (slotIndex >= 0) slots.splice(slotIndex, 1);
    };

    const settleFallback = (task: QueuedTask, forceRejectOnDetached = false) => {
        cleanupTask(task);
        if (forceRejectOnDetached && task.callerBufferTransferred) {
            const payload = task.request.kind === 'scanGraphics'
                ? task.request.payload.pixels.data
                : (task.request as Extract<PdfComputeWorkerRequest, {kind: 'strip' | 'stripBatch'}>).payload.bytes;
            if (payload.byteLength !== task.originalByteLength) {
                task.reject(new Error('PDF 计算 Worker 异常退出且输入缓冲已移交'));
                return;
            }
        }
        try { task.resolve(task.fallback()); }
        catch (fallbackError) { task.reject(fallbackError); }
    };

    const spawnSlot = (): WorkerSlot | null => {
        if (disposed || spawnExhausted || slots.length >= targetCount) return null;
        let worker: PdfWorkerPort | null = null;
        try {
            worker = factory();
        } catch {
            worker = null;
        }
        if (!worker) {
            spawnExhausted = true;
            return null;
        }
        const slot: WorkerSlot = {worker, busy: false, activeId: null};
        worker.onmessage = (event) => {
            const response = event.data;
            const active = inflight.get(response.id);
            if (!active) return;
            inflight.delete(response.id);
            slot.busy = false;
            slot.activeId = null;
            cleanupTask(active.task);
            if (response.ok) {
                runtimeWorkerErrors = 0;
                active.task.resolve(response.result);
            } else {
                active.task.reject(new Error(response.error));
            }
            dispatch();
        };
        worker.onerror = () => {
            const active = slot.activeId !== null ? inflight.get(slot.activeId) : undefined;
            if (active) {
                inflight.delete(active.task.id);
                settleFallback(active.task, true);
            }
            terminateSlot(slot);
            runtimeWorkerErrors += 1;
            if (runtimeWorkerErrors >= MAX_RUNTIME_WORKER_ERRORS) spawnExhausted = true;
            dispatch();
        };
        slots.push(slot);
        return slot;
    };

    const dispatch = () => {
        while (queue.length > 0) {
            const slot = slots.find(candidate => !candidate.busy) ?? spawnSlot();
            if (!slot) break;
            const task = queue.shift()!;
            slot.busy = true;
            slot.activeId = task.id;
            inflight.set(task.id, {slot, task});
            try {
                slot.worker.postMessage(task.request, task.transfer);
            } catch {
                inflight.delete(task.id);
                slot.busy = false;
                slot.activeId = null;
                settleFallback(task, true);
            }
        }
        if (queue.length > 0 && slots.length === 0) {
            while (queue.length > 0) {
                settleFallback(queue.shift()!);
            }
        }
    };

    const submit = <T extends PdfComputeTaskResult>(
        buildRequest: (id: number) => {
            request: PdfComputeWorkerRequest;
            transfer?: Transferable[];
            callerBufferTransferred?: boolean;
            originalByteLength?: number;
        },
        fallback: () => T,
        signal?: AbortSignal,
        taskOptions?: PdfComputeTaskOptions,
    ): Promise<T> => {
        if (signal?.aborted) {
            return Promise.reject(new DOMException('PDF 计算任务已取消', 'AbortError'));
        }
        if (disposed || (slots.length === 0 && spawnExhausted)) {
            return Promise.resolve().then(fallback);
        }
        const id = nextId++;
        const built = buildRequest(id);
        return new Promise<T>((resolve, reject) => {
            let task!: QueuedTask;
            const onAbort = () => {
                const queueIndex = queue.indexOf(task);
                if (queueIndex >= 0) {
                    queue.splice(queueIndex, 1);
                    cleanupTask(task);
                    reject(new DOMException('PDF 计算任务已取消', 'AbortError'));
                    return;
                }
                const active = inflight.get(task.id)!;
                inflight.delete(task.id);
                terminateSlot(active.slot);
                cleanupTask(task);
                reject(new DOMException('PDF 计算任务已取消', 'AbortError'));
                dispatch();
            };
            task = {
                id,
                priorityKey: taskOptions?.priorityKey,
                request: built.request,
                transfer: built.transfer ?? [],
                callerBufferTransferred: built.callerBufferTransferred ?? false,
                originalByteLength: built.originalByteLength ?? 0,
                signal,
                onAbort: signal ? onAbort : undefined,
                fallback,
                resolve: resolve as (value: PdfComputeTaskResult) => void,
                reject,
            };
            signal?.addEventListener('abort', onAbort, {once: true});
            if (taskOptions?.prioritize) queue.unshift(task);
            else queue.push(task);
            dispatch();
        });
    };

    return {
        get size() {
            return slots.length;
        },
        runLayout(input, signal, taskOptions) {
            return submit(
                id => ({request: {id, kind: 'layout', payload: input}}),
                () => analyzePdfPageLayout(input),
                signal,
                taskOptions,
            );
        },
        runStrip(input, signal, taskOptions) {
            return submit(
                id => {
                    const prepared = prepareOwnedBytes(input.bytes, input.transferBytes);
                    return {
                        request: {id, kind: 'strip', payload: {bytes: prepared.owned, options: input.options}},
                        transfer: prepared.transfer,
                        callerBufferTransferred: prepared.callerBufferTransferred,
                        originalByteLength: input.bytes.byteLength,
                    };
                },
                () => stripPdfContentText(input.bytes, input.options),
                signal,
                taskOptions,
            );
        },
        runStripBatch(input, signal, taskOptions) {
            return submit(
                id => {
                    const prepared = prepareOwnedBytes(input.bytes, input.transferBytes);
                    return {
                        request: {id, kind: 'stripBatch', payload: {bytes: prepared.owned, regions: input.regions, options: input.options}},
                        transfer: prepared.transfer,
                        callerBufferTransferred: prepared.callerBufferTransferred,
                        originalByteLength: input.bytes.byteLength,
                    };
                },
                () => stripPdfContentStreamBatch(input.bytes, input.regions, input.options),
                signal,
                taskOptions,
            );
        },
        runPagePipeline(input, signal, taskOptions) {
            return submit(
                id => ({request: {id, kind: 'pagePipeline', payload: input}}),
                () => runPdfPagePipelineTask(input),
                signal,
                taskOptions,
            );
        },
        runScanGraphics(input, signal, taskOptions) {
            return submit(
                id => {
                    const data = input.pixels.data;
                    const isFullBuffer = data.byteOffset === 0 && data.byteLength === data.buffer.byteLength;
                    const owned = input.transferPixels === true && isFullBuffer ? data : data.slice();
                    return {
                        request: {
                            id,
                            kind: 'scanGraphics',
                            payload: {
                                pixels: {width: input.pixels.width, height: input.pixels.height, data: owned},
                                pointsPerPixel: input.pointsPerPixel,
                            },
                        },
                        transfer: [owned.buffer],
                        callerBufferTransferred: owned === data,
                        originalByteLength: data.byteLength,
                    };
                },
                () => detectPdfScanGraphicsSync(input.pixels, input.pointsPerPixel),
                signal,
                taskOptions,
            );
        },
        promote(priorityKey) {
            if (!queue.length) return;
            const promoted: QueuedTask[] = [];
            const rest: QueuedTask[] = [];
            for (const task of queue) {
                if (task.priorityKey === priorityKey) promoted.push(task);
                else rest.push(task);
            }
            if (!promoted.length) return;
            queue.length = 0;
            queue.push(...promoted, ...rest);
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
