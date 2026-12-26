/**
 * @file src/features/video-subtitle/offscreen/streamingPipeline.ts
 * 文件职责：提供纯有界生产者/消费者环形缓冲区流水线，用于重叠音频流式解封装、前置变换（如 Silero VAD / SpeechPacker）与下游 ASR 推理。
 * 主要内容：导出 DEFAULT_PIPELINE_BUFFER_WINDOWS（推荐 2–3 窗）、clampPipelineBufferWindows、固定容量 O(1) 环形缓冲区 createStreamingWindowRing，以及支持背压等待、代次化 seek 即时清空、AbortSignal 联动取消、零悬挂 Promise 清理与重叠耗时遥测的 runStreamingPipeline。
 * 模块边界：不直接导入 mediabunny、sileroVad、speechPacker 或任何 DOM API；下游通过 produce、可选 transformWindow 与 consume 回调注入，保持完全解耦。
 */

export const MIN_PIPELINE_BUFFER_WINDOWS = 1;
export const MAX_PIPELINE_BUFFER_WINDOWS = 3;
/** 默认环形缓冲区容量（推荐 2–3 窗，在首帧延迟、重叠收益与内存峰值间取得平衡）。 */
export const DEFAULT_PIPELINE_BUFFER_WINDOWS = 3;

export interface StreamingPipelineTelemetry {
    readonly decodedWindows: number;
    readonly producedItems: number;
    readonly inferredWindows: number;
    readonly vadStrippedMs: number;
    readonly droppedOnFlush: number;
    readonly seekFlushes: number;
    readonly producerTimeMs: number;
    readonly consumerTimeMs: number;
    readonly wallTimeMs: number;
    readonly overlapSavedMs: number;
    readonly peakBuffered: number;
}

export interface StreamingWindowRing<T> {
    readonly capacity: number;
    readonly size: number;
    readonly peakSize: number;
    readonly isFull: boolean;
    readonly isEmpty: boolean;
    push(item: T): boolean;
    shift(): T | undefined;
    clear(): number;
}

export interface StreamingPipelineFlushResult {
    readonly generation: number;
    readonly dropped: number;
}

export interface StreamingPipelineController {
    readonly generation: number;
    readonly seekMs: number | undefined;
    flushForSeek(seekToMs?: number): StreamingPipelineFlushResult;
}

export interface StreamingPipelineTransformResult<TItem> {
    readonly items: readonly TItem[];
    readonly strippedMs?: number;
}

export interface StreamingPipelineProduceContext<TWindow> {
    push: (window: TWindow) => Promise<void>;
    readonly signal: AbortSignal;
    /** 实时只读代次 getter：跨 await 或 flushForSeek 后请读取 ctx.generation，勿在入口处解构快照。 */
    readonly generation: number;
    getSeekMs: () => number | undefined;
}

export interface StreamingPipelineStageContext {
    readonly signal: AbortSignal;
    readonly generation: number;
}

export interface RunStreamingPipelineOptions<TWindow, TItem = TWindow> {
    produce: (ctx: StreamingPipelineProduceContext<TWindow>) => Promise<void>;
    transformWindow?: (
        window: TWindow,
        ctx: StreamingPipelineStageContext,
    ) => Promise<StreamingPipelineTransformResult<TItem> | readonly TItem[]> | StreamingPipelineTransformResult<TItem> | readonly TItem[];
    consume: (item: TItem, ctx: StreamingPipelineStageContext) => Promise<void> | void;
    maxBufferedWindows?: number;
    signal?: AbortSignal;
    onTelemetry?: (snapshot: StreamingPipelineTelemetry) => void;
    onController?: (controller: StreamingPipelineController) => void;
}

export interface StreamingPipelineResult {
    readonly telemetry: StreamingPipelineTelemetry;
    readonly aborted: boolean;
    readonly seekGeneration: number;
}

interface Waiter {
    resolve: () => void;
    reject: (reason?: unknown) => void;
}

/** 将窗口缓冲容量钳制在 [1, 3] 范围内（默认 3，推荐 2–3）。 */
export function clampPipelineBufferWindows(maxBuffered?: number): number {
    if (maxBuffered === undefined || !Number.isFinite(maxBuffered)) {
        return DEFAULT_PIPELINE_BUFFER_WINDOWS;
    }
    return Math.min(MAX_PIPELINE_BUFFER_WINDOWS, Math.max(MIN_PIPELINE_BUFFER_WINDOWS, Math.floor(maxBuffered)));
}

/** 创建固定容量的 O(1) 环形缓冲区，shift/clear 时显式置空槽位以便 GC 回收大块音频数组。 */
export function createStreamingWindowRing<T>(maxBuffered?: number): StreamingWindowRing<T> {
    const capacity = clampPipelineBufferWindows(maxBuffered);
    const slots = new Array<T | undefined>(capacity);
    let head = 0;
    let tail = 0;
    let count = 0;
    let peak = 0;

    return {
        capacity,
        get size() {
            return count;
        },
        get peakSize() {
            return peak;
        },
        get isFull() {
            return count === capacity;
        },
        get isEmpty() {
            return count === 0;
        },
        push(item: T): boolean {
            if (count === capacity) return false;
            slots[tail] = item;
            tail = (tail + 1) % capacity;
            count += 1;
            if (count > peak) {
                peak = count;
            }
            return true;
        },
        shift(): T | undefined {
            if (count === 0) return undefined;
            const item = slots[head];
            slots[head] = undefined;
            head = (head + 1) % capacity;
            count -= 1;
            return item;
        },
        clear(): number {
            const dropped = count;
            for (let i = 0; i < count; i += 1) {
                slots[(head + i) % capacity] = undefined;
            }
            head = 0;
            tail = 0;
            count = 0;
            return dropped;
        },
    };
}

/** 运行有界生产者/消费者重叠流水线，支持背压、代次化 seek 清空、取消联动与重叠遥测。 */
export async function runStreamingPipeline<TWindow, TItem = TWindow>(
    options: RunStreamingPipelineOptions<TWindow, TItem>,
): Promise<StreamingPipelineResult> {
    const ring = createStreamingWindowRing<TItem>(options.maxBufferedWindows);
    const linkedController = new AbortController();
    const externalSignal = options.signal;

    let seekGeneration = 0;
    let pendingSeekMs: number | undefined;
    let decodedWindows = 0;
    let producedItems = 0;
    let inferredWindows = 0;
    let vadStrippedMs = 0;
    let droppedOnFlush = 0;
    let seekFlushes = 0;
    let producerTimeMs = 0;
    let producerBlockedMs = 0;
    let consumerTimeMs = 0;
    let wallStartedAt = performance.now();
    let finalWallTimeMs: number | null = null;
    let aborted = false;
    let hasFatalError = false;
    let fatalError: unknown;
    let producerDone = false;
    let pipelineClosed = false;

    const spaceWaiters: Waiter[] = [];
    let activeBackpressureWaiters = 0;
    let backpressureStartedAt = 0;
    let itemWaiter: (() => void) | null = null;

    const snapshotTelemetry = (): StreamingPipelineTelemetry => {
        const wallTimeMs = finalWallTimeMs ?? Math.max(0, performance.now() - wallStartedAt);
        return {
            decodedWindows,
            producedItems,
            inferredWindows,
            vadStrippedMs,
            droppedOnFlush,
            seekFlushes,
            producerTimeMs,
            consumerTimeMs,
            wallTimeMs,
            overlapSavedMs: Math.max(0, (producerTimeMs + consumerTimeMs) - wallTimeMs),
            peakBuffered: ring.peakSize,
        };
    };

    const emitTelemetry = (): void => {
        options.onTelemetry?.(snapshotTelemetry());
    };

    const wakeOneSpaceWaiter = (): void => {
        spaceWaiters.shift()?.resolve();
    };

    const resolveAllSpaceWaiters = (): void => {
        for (const waiter of spaceWaiters.splice(0)) {
            waiter.resolve();
        }
    };

    const rejectAllSpaceWaiters = (reason: unknown): void => {
        for (const waiter of spaceWaiters.splice(0)) {
            waiter.reject(reason);
        }
    };

    const wakeItemWaiter = (): void => {
        const waiter = itemWaiter;
        itemWaiter = null;
        waiter?.();
    };

    const waitForSpace = async (): Promise<void> => {
        if (activeBackpressureWaiters === 0) {
            backpressureStartedAt = performance.now();
        }
        activeBackpressureWaiters += 1;
        try {
            await new Promise<void>((resolve, reject) => {
                spaceWaiters.push({resolve, reject});
            });
        } finally {
            activeBackpressureWaiters -= 1;
            if (activeBackpressureWaiters === 0) {
                producerBlockedMs += Math.max(0, performance.now() - backpressureStartedAt);
            }
        }
    };

    const waitForItem = (): Promise<void> => new Promise<void>((resolve) => {
        itemWaiter = resolve;
    });

    const controller: StreamingPipelineController = {
        get generation() {
            return seekGeneration;
        },
        get seekMs() {
            return pendingSeekMs;
        },
        flushForSeek(seekToMs?: number): StreamingPipelineFlushResult {
            if (pipelineClosed) {
                return {generation: seekGeneration, dropped: 0};
            }
            seekGeneration += 1;
            pendingSeekMs = seekToMs;
            const dropped = ring.clear();
            droppedOnFlush += dropped;
            seekFlushes += 1;
            resolveAllSpaceWaiters();
            emitTelemetry();
            return {generation: seekGeneration, dropped};
        },
    };

    options.onController?.(controller);

    if (externalSignal?.aborted) {
        aborted = true;
        pipelineClosed = true;
        finalWallTimeMs = 0;
        linkedController.abort();
        const telemetry = snapshotTelemetry();
        options.onTelemetry?.(telemetry);
        return {telemetry, aborted: true, seekGeneration};
    }

    const onExternalAbort = (): void => {
        aborted = true;
        linkedController.abort();
        ring.clear();
        resolveAllSpaceWaiters();
        wakeItemWaiter();
    };
    externalSignal?.addEventListener('abort', onExternalAbort, {once: true});

    const failPipeline = (error: unknown): void => {
        if (!aborted && !hasFatalError) {
            hasFatalError = true;
            fatalError = error;
            linkedController.abort();
            rejectAllSpaceWaiters(error);
        }
    };

    const push = async (window: TWindow): Promise<void> => {
        if (aborted || hasFatalError) return;
        const pushGeneration = seekGeneration;
        decodedWindows += 1;
        let items: readonly TItem[];
        if (options.transformWindow) {
            const transformed = await options.transformWindow(window, {
                signal: linkedController.signal,
                generation: pushGeneration,
            });
            if (Array.isArray(transformed)) {
                items = transformed;
            } else {
                const transformResult = transformed as StreamingPipelineTransformResult<TItem>;
                items = transformResult.items;
                vadStrippedMs += Math.max(0, transformResult.strippedMs ?? 0);
            }
        } else {
            items = [window as unknown as TItem];
        }
        if (aborted || hasFatalError || pushGeneration !== seekGeneration) return;
        if (items.length === 0) {
            emitTelemetry();
            return;
        }
        for (const item of items) {
            while (ring.isFull) {
                await waitForSpace();
            }
            if (aborted || hasFatalError || pushGeneration !== seekGeneration) return;
            ring.push(item);
            producedItems += 1;
            emitTelemetry();
            wakeItemWaiter();
        }
    };

    wallStartedAt = performance.now();

    const producerTask = (async () => {
        const producerStartedAt = performance.now();
        try {
            await options.produce({
                push,
                signal: linkedController.signal,
                get generation() {
                    return seekGeneration;
                },
                getSeekMs: () => pendingSeekMs,
            });
        } catch (error) {
            failPipeline(error);
        } finally {
            producerTimeMs = Math.max(0, (performance.now() - producerStartedAt) - producerBlockedMs);
            producerDone = true;
            wakeItemWaiter();
        }
    })();

    const consumerTask = (async () => {
        try {
            while (!aborted && !hasFatalError) {
                const item = ring.shift();
                if (item === undefined) {
                    if (producerDone) break;
                    await waitForItem();
                    continue;
                }
                const itemGeneration = seekGeneration;
                wakeOneSpaceWaiter();
                const consumeStartedAt = performance.now();
                try {
                    await options.consume(item, {
                        signal: linkedController.signal,
                        generation: itemGeneration,
                    });
                } finally {
                    consumerTimeMs += Math.max(0, performance.now() - consumeStartedAt);
                }
                inferredWindows += 1;
                emitTelemetry();
            }
        } catch (error) {
            failPipeline(error);
        }
    })();

    try {
        await Promise.all([producerTask, consumerTask]);
    } finally {
        externalSignal?.removeEventListener('abort', onExternalAbort);
        pipelineClosed = true;
        ring.clear();
        resolveAllSpaceWaiters();
        wakeItemWaiter();
        finalWallTimeMs = Math.max(0, performance.now() - wallStartedAt);
        emitTelemetry();
    }

    if (hasFatalError && !aborted) {
        throw fatalError;
    }

    return {
        telemetry: snapshotTelemetry(),
        aborted,
        seekGeneration,
    };
}
