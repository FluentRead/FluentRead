/**
 * @file tests/videoStreamingPipeline.test.ts
 * 文件职责：全面验证 streamingPipeline 有界环形缓冲区流水线与 directMediaSource.streamDirectMediaPipelined 薄封装。
 * 主要内容：覆盖缓冲区容量钳制、O(1) 环形队列回绕与槽位清理、真实异步生产者/消费者重叠遥测、背压与并发等待唤醒、transformWindow（静音剔除/多窗拆分/纯数组/过期代次丢弃）、flushForSeek 即时清空、预取消与运行中取消、生产者/变换/消费者错误传播与零悬挂 Promise，以及 streamDirectMediaPipelined 集成路径。
 * 模块边界：通过可控 Deferred Promise 与依赖注入模拟解码、VAD 变换和 Whisper 推理，不依赖 mediabunny、网络或浏览器进程。
 */
import {describe, expect, it, vi} from 'vitest';
import {
    clampPipelineBufferWindows,
    createStreamingWindowRing,
    DEFAULT_PIPELINE_BUFFER_WINDOWS,
    MAX_PIPELINE_BUFFER_WINDOWS,
    MIN_PIPELINE_BUFFER_WINDOWS,
    runStreamingPipeline,
    type StreamingPipelineController,
    type StreamingPipelineTelemetry,
} from '@/src/features/video-subtitle/offscreen/streamingPipeline';
import {
    streamDirectMediaPipelined,
    type DirectMediaDependencies,
} from '@/src/features/video-subtitle/offscreen/directMediaSource';
import type {StreamingAudioWindow} from '@/src/features/video-subtitle/offscreen/streamingAudioDecoder';

function createDeferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return {promise, resolve, reject};
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('streamingPipeline 环形缓冲区与容量钳制', () => {
    it('clampPipelineBufferWindows 默认 3 并将输入钳制到 [1, 3]', () => {
        expect(DEFAULT_PIPELINE_BUFFER_WINDOWS).toBe(3);
        expect(MIN_PIPELINE_BUFFER_WINDOWS).toBe(1);
        expect(MAX_PIPELINE_BUFFER_WINDOWS).toBe(3);
        expect(clampPipelineBufferWindows()).toBe(3);
        expect(clampPipelineBufferWindows(Number.NaN)).toBe(3);
        expect(clampPipelineBufferWindows(Number.POSITIVE_INFINITY)).toBe(3);
        expect(clampPipelineBufferWindows(0)).toBe(1);
        expect(clampPipelineBufferWindows(-10)).toBe(1);
        expect(clampPipelineBufferWindows(1.9)).toBe(1);
        expect(clampPipelineBufferWindows(2.7)).toBe(2);
        expect(clampPipelineBufferWindows(3)).toBe(3);
        expect(clampPipelineBufferWindows(99)).toBe(3);
    });

    it('createStreamingWindowRing 支持 O(1) 回绕读写、满拒收、空返回 undefined 与 clear 清空统计', () => {
        const ring = createStreamingWindowRing<string>(3);
        expect(ring.capacity).toBe(3);
        expect(ring.size).toBe(0);
        expect(ring.peakSize).toBe(0);
        expect(ring.isEmpty).toBe(true);
        expect(ring.isFull).toBe(false);
        expect(ring.shift()).toBeUndefined();

        expect(ring.push('a')).toBe(true);
        expect(ring.push('b')).toBe(true);
        expect(ring.push('c')).toBe(true);
        expect(ring.isFull).toBe(true);
        expect(ring.isEmpty).toBe(false);
        expect(ring.size).toBe(3);
        expect(ring.peakSize).toBe(3);
        expect(ring.push('overflow')).toBe(false);

        expect(ring.shift()).toBe('a');
        expect(ring.shift()).toBe('b');
        expect(ring.size).toBe(1);
        expect(ring.isFull).toBe(false);

        // 触发 tail 回绕
        expect(ring.push('d')).toBe(true);
        expect(ring.push('e')).toBe(true);
        expect(ring.isFull).toBe(true);
        expect(ring.shift()).toBe('c');
        expect(ring.size).toBe(2);

        // clear 返回丢弃数并重置队列但保留 peakSize
        expect(ring.clear()).toBe(2);
        expect(ring.size).toBe(0);
        expect(ring.isEmpty).toBe(true);
        expect(ring.peakSize).toBe(3);
        expect(ring.shift()).toBeUndefined();
        expect(ring.clear()).toBe(0);

        expect(ring.push('after-clear')).toBe(true);
        expect(ring.shift()).toBe('after-clear');
    });
});

describe('runStreamingPipeline 重叠执行、背压与变换', () => {
    it('重叠执行生产者解码与消费者推理并记录准确的 overlapSavedMs 与遥测快照', async () => {
        const consumed: number[] = [];
        const snapshots: StreamingPipelineTelemetry[] = [];

        const result = await runStreamingPipeline<number>({
            maxBufferedWindows: 3,
            onTelemetry: (snap) => snapshots.push(snap),
            produce: async ({push}) => {
                for (let i = 0; i < 4; i += 1) {
                    await delay(25);
                    await push(i);
                }
            },
            consume: async (item) => {
                await delay(35);
                consumed.push(item);
            },
        });

        expect(consumed).toEqual([0, 1, 2, 3]);
        expect(result.aborted).toBe(false);
        expect(result.seekGeneration).toBe(0);
        expect(result.telemetry.decodedWindows).toBe(4);
        expect(result.telemetry.producedItems).toBe(4);
        expect(result.telemetry.inferredWindows).toBe(4);
        expect(result.telemetry.vadStrippedMs).toBe(0);
        expect(result.telemetry.droppedOnFlush).toBe(0);
        expect(result.telemetry.seekFlushes).toBe(0);
        expect(result.telemetry.peakBuffered).toBeGreaterThanOrEqual(1);
        expect(result.telemetry.peakBuffered).toBeLessThanOrEqual(3);
        expect(result.telemetry.producerTimeMs).toBeGreaterThan(0);
        expect(result.telemetry.consumerTimeMs).toBeGreaterThan(0);
        expect(result.telemetry.wallTimeMs).toBeGreaterThan(0);
        expect(result.telemetry.overlapSavedMs).toBe(
            Math.max(0, (result.telemetry.producerTimeMs + result.telemetry.consumerTimeMs) - result.telemetry.wallTimeMs),
        );
        expect(result.telemetry.overlapSavedMs).toBeGreaterThan(20);
        expect(snapshots.length).toBeGreaterThanOrEqual(8);
        expect(snapshots.at(-1)).toEqual(result.telemetry);
    });

    it('环形队列达到上限时实施背压并支持多个并发 push 公平唤醒，且不把阻塞时间计入 producerTimeMs', async () => {
        const consumerStarted = createDeferred();
        const releaseConsumer = createDeferred();
        const consumed: number[] = [];
        let push3Resolved = false;
        let push4Resolved = false;

        const run = runStreamingPipeline<number>({
            maxBufferedWindows: 2,
            produce: async ({push}) => {
                await push(0);
                await consumerStarted.promise;
                await push(1);
                await push(2);
                const p3 = push(3).then(() => { push3Resolved = true; });
                const p4 = push(4).then(() => { push4Resolved = true; });
                await delay(30);
                expect(push3Resolved).toBe(false);
                expect(push4Resolved).toBe(false);
                releaseConsumer.resolve();
                await Promise.all([p3, p4]);
            },
            consume: async (item) => {
                consumed.push(item);
                if (item === 0) {
                    consumerStarted.resolve();
                    await releaseConsumer.promise;
                }
            },
        });

        const result = await run;
        expect(consumed).toEqual([0, 1, 2, 3, 4]);
        expect(result.telemetry.peakBuffered).toBe(2);
        expect(result.telemetry.decodedWindows).toBe(5);
        expect(result.telemetry.producedItems).toBe(5);
        expect(result.telemetry.inferredWindows).toBe(5);
    });

    it('支持 transformWindow 对象/数组返回、纯静音跳过、多窗拆分及过期代次结果丢弃', async () => {
        const consumed: string[] = [];
        const telemetrySnapshots: StreamingPipelineTelemetry[] = [];
        const transformGate = createDeferred();
        const transformEntered = createDeferred();
        let controller!: StreamingPipelineController;

        const result = await runStreamingPipeline<string, string>({
            maxBufferedWindows: 2,
            onController: (ctrl) => { controller = ctrl; },
            onTelemetry: (snap) => telemetrySnapshots.push(snap),
            transformWindow: async (win, {generation}) => {
                if (win === 'silence') {
                    return {items: [], strippedMs: 5_000};
                }
                if (win === 'split') {
                    return {items: ['s1', 's2', 's3'], strippedMs: 1_200};
                }
                if (win === 'no-stripped') {
                    return {items: ['ns']};
                }
                if (win === 'negative-stripped') {
                    return {items: ['neg'], strippedMs: -100};
                }
                if (win === 'plain-array') {
                    return ['arr1', 'arr2'];
                }
                if (win === 'stale-transform') {
                    transformEntered.resolve();
                    await transformGate.promise;
                    return {items: [`stale-${generation}`], strippedMs: 50};
                }
                return [win];
            },
            produce: async (ctx) => {
                await ctx.push('silence');
                await ctx.push('split');
                await ctx.push('no-stripped');
                await ctx.push('negative-stripped');
                await ctx.push('plain-array');
                const stalePush = ctx.push('stale-transform');
                await transformEntered.promise;
                controller.flushForSeek(4_000);
                transformGate.resolve();
                await stalePush;
                expect(ctx.generation).toBe(1);
                await ctx.push('fresh');
            },
            consume: async (item) => {
                consumed.push(item);
            },
        });

        expect(consumed).not.toContain('stale-0');
        expect(consumed).toContain('fresh');
        expect(result.telemetry.decodedWindows).toBe(7);
        expect(result.telemetry.vadStrippedMs).toBe(6_250);
        expect(result.telemetry.seekFlushes).toBe(1);
        expect(telemetrySnapshots.some((snap) => snap.decodedWindows === 1 && snap.producedItems === 0 && snap.vadStrippedMs === 5_000)).toBe(true);
    });
});

describe('runStreamingPipeline seek 清空、取消联动与错误处理', () => {
    it('flushForSeek 递增代次、清空队列中旧窗、唤醒阻塞生产者并丢弃旧代次窗口', async () => {
        const consumerHolding = createDeferred();
        const releaseConsumer = createDeferred();
        const consumed: number[] = [];
        let controller!: StreamingPipelineController;
        let flushResult: {generation: number; dropped: number} | undefined;

        const result = await runStreamingPipeline<number>({
            maxBufferedWindows: 3,
            onController: (ctrl) => { controller = ctrl; },
            produce: async (ctx) => {
                expect(controller.generation).toBe(0);
                expect(controller.seekMs).toBeUndefined();
                await ctx.push(0);
                await consumerHolding.promise;
                await ctx.push(1);
                await ctx.push(2);
                await ctx.push(3);
                const blockedPush4 = ctx.push(4);
                await delay(10);
                flushResult = controller.flushForSeek(15_000);
                await blockedPush4;
                expect(ctx.generation).toBe(1);
                expect(ctx.getSeekMs()).toBe(15_000);
                expect(controller.seekMs).toBe(15_000);
                await ctx.push(5);
                releaseConsumer.resolve();
            },
            consume: async (item, ctx) => {
                consumed.push(item);
                if (item === 0) {
                    expect(ctx.generation).toBe(0);
                    ctx.signal.addEventListener('abort', () => releaseConsumer.resolve(), {once: true});
                    consumerHolding.resolve();
                    await releaseConsumer.promise;
                } else {
                    expect(ctx.generation).toBe(1);
                }
            },
        });

        expect(flushResult).toEqual({generation: 1, dropped: 3});
        expect(consumed).toEqual([0, 5]);
        expect(result.seekGeneration).toBe(1);
        expect(result.telemetry.droppedOnFlush).toBe(3);
        expect(result.telemetry.seekFlushes).toBe(1);
        expect(result.telemetry.inferredWindows).toBe(2);

        // 流水线关闭后再触发 flushForSeek 应安全无副作用
        expect(controller.flushForSeek(99_000)).toEqual({generation: 1, dropped: 0});
    });

    it('支持预取消 AbortSignal 与运行中背压/空等状态下的取消清理', async () => {
        const preAborted = new AbortController();
        preAborted.abort();
        let capturedCtrl!: StreamingPipelineController;
        const produceSpy = vi.fn(async () => {});
        const consumeSpy = vi.fn(async () => {});
        const onTelemetry = vi.fn();

        const preResult = await runStreamingPipeline<number>({
            signal: preAborted.signal,
            onController: (c) => { capturedCtrl = c; },
            onTelemetry,
            produce: produceSpy,
            consume: consumeSpy,
        });
        expect(preResult.aborted).toBe(true);
        expect(preResult.seekGeneration).toBe(0);
        expect(preResult.telemetry.decodedWindows).toBe(0);
        expect(produceSpy).not.toHaveBeenCalled();
        expect(consumeSpy).not.toHaveBeenCalled();
        expect(onTelemetry).toHaveBeenCalledOnce();
        expect(capturedCtrl.flushForSeek(100)).toEqual({generation: 0, dropped: 0});

        // 运行中背压时取消：唤醒阻塞 push 并清理已入队窗口
        const midAbort = new AbortController();
        const holding = createDeferred();
        const midConsumed: number[] = [];
        const midResult = await runStreamingPipeline<number>({
            maxBufferedWindows: 1,
            signal: midAbort.signal,
            produce: async ({push, signal}) => {
                await push(0);
                await holding.promise;
                await push(1);
                const blocked = push(2);
                await delay(10);
                midAbort.abort();
                await blocked;
                expect(signal.aborted).toBe(true);
                // 取消后再 push 应直接忽略
                await push(3);
            },
            consume: async (item) => {
                midConsumed.push(item);
                holding.resolve();
                await delay(30);
            },
        });
        expect(midResult.aborted).toBe(true);
        expect(midConsumed).toEqual([0]);

        // 消费者空等期间取消：唤醒消费者立即退出
        const idleAbort = new AbortController();
        const idleResult = await runStreamingPipeline<number>({
            signal: idleAbort.signal,
            produce: async () => {
                await delay(15);
                idleAbort.abort();
                await delay(5);
            },
            consume: async () => {},
        });
        expect(idleResult.aborted).toBe(true);
    });

    it('生产者异常、transformWindow 异常与消费者异常均会中止链路、唤醒等待者并透传首错', async () => {
        // 生产者抛错（消费者正等待新窗）
        await expect(runStreamingPipeline<number>({
            produce: async ({signal}) => {
                await delay(10);
                expect(signal.aborted).toBe(false);
                throw new Error('producer boom');
            },
            consume: async () => {},
        })).rejects.toThrow('producer boom');

        // transformWindow 抛错
        await expect(runStreamingPipeline<number>({
            produce: async ({push}) => {
                await push(1);
            },
            transformWindow: async () => {
                throw new Error('vad boom');
            },
            consume: async () => {},
        })).rejects.toThrow('vad boom');

        // 消费者抛错且生产者阻塞在背压队列中；若生产者捕获错误后再调用 push，也应静默返回且仍抛出消费者首错
        const holding = createDeferred();
        let caughtInProducer: unknown;
        await expect(runStreamingPipeline<number>({
            maxBufferedWindows: 1,
            produce: async ({push}) => {
                await push(0);
                await holding.promise;
                await push(1);
                try {
                    await push(2);
                } catch (error) {
                    caughtInProducer = error;
                    await push(3);
                    throw new Error('secondary producer error');
                }
            },
            consume: async () => {
                holding.resolve();
                await delay(20);
                throw new Error('consumer boom');
            },
        })).rejects.toThrow('consumer boom');
        expect(caughtInProducer).toBeInstanceOf(Error);
        expect((caughtInProducer as Error).message).toBe('consumer boom');
    });
});

describe('directMediaSource.streamDirectMediaPipelined 集成封装', () => {
    it('重叠直连流式解封装、transformWindow 与 consume，并透传 userAgent / controller / telemetry', async () => {
        const windows: StreamingAudioWindow[] = [
            {startMs: 0, endMs: 1_000, pcm: new Float32Array([0, 0]), sequence: 0},
            {startMs: 1_000, endMs: 2_000, pcm: new Float32Array([0.5, -0.5]), sequence: 1},
            {startMs: 2_000, endMs: 3_000, pcm: new Float32Array([0.2, 0.3]), sequence: 2},
        ];
        const consumedSeqs: number[] = [];
        const snapshots: StreamingPipelineTelemetry[] = [];
        let capturedCtrl: StreamingPipelineController | undefined;
        let receivedUa: string | undefined;

        const deps: DirectMediaDependencies = {
            probeSubtitles: async () => null,
            streamAudio: async (_source, opts) => {
                receivedUa = opts.userAgent;
                for (const win of windows) {
                    await opts.onWindow(win);
                }
                return {tier: 'webcodecs', sampleRate: 16_000, durationMs: 3_000, windowCount: 3};
            },
        };

        const result = await streamDirectMediaPipelined<StreamingAudioWindow>(
            {kind: 'blob', file: new Blob([new Uint8Array([1, 2, 3])])},
            {
                maxBufferedWindows: 2,
                userAgent: 'TestAgent/1.0',
                signal: new AbortController().signal,
                onController: (ctrl) => { capturedCtrl = ctrl; },
                onTelemetry: (snap) => snapshots.push(snap),
                transformWindow: (win) => (win.sequence === 0
                    ? {items: [], strippedMs: 1_000}
                    : {items: [win]}),
                consume: async (win) => {
                    await delay(10);
                    consumedSeqs.push(win.sequence);
                },
            },
            deps,
        );

        expect(receivedUa).toBe('TestAgent/1.0');
        expect(capturedCtrl).toBeDefined();
        expect(consumedSeqs).toEqual([1, 2]);
        expect(result.media).toEqual({
            status: 'streamed',
            sourceKind: 'blob',
            tier: 'webcodecs',
            windowCount: 3,
            durationMs: 3_000,
        });
        expect(result.pipeline.telemetry.decodedWindows).toBe(3);
        expect(result.pipeline.telemetry.producedItems).toBe(2);
        expect(result.pipeline.telemetry.inferredWindows).toBe(2);
        expect(result.pipeline.telemetry.vadStrippedMs).toBe(1_000);
        expect(snapshots.length).toBeGreaterThan(0);
    });

    it('支持最小默认参数（回退空 Blob）及预取消 signal 映射 sourceKind 对应 fallback', async () => {
        const emptyResult = await streamDirectMediaPipelined(
            {kind: 'blob', file: new Blob([new Uint8Array(0)])},
            {consume: () => {}},
        );
        expect(emptyResult.media.status).toBe('fallback');
        expect(emptyResult.pipeline.aborted).toBe(false);

        const aborted = new AbortController();
        aborted.abort();
        const abortedBlob = await streamDirectMediaPipelined(
            {kind: 'blob', file: new Blob([new Uint8Array(1)])},
            {signal: aborted.signal, consume: () => {}},
        );
        expect(abortedBlob.media).toEqual({
            status: 'fallback',
            sourceKind: 'blob',
            fallback: 'whole-file',
            reason: 'aborted',
        });
        expect(abortedBlob.pipeline.aborted).toBe(true);

        const abortedBili = await streamDirectMediaPipelined(
            {kind: 'bilibili-dash', candidateUrls: ['https://a.bilivideo.com/1.m4s']},
            {signal: aborted.signal, consume: () => {}},
        );
        expect(abortedBili.media).toEqual({
            status: 'fallback',
            sourceKind: 'bilibili-dash',
            fallback: 'content-script-range',
            reason: 'aborted',
        });
    });
});
