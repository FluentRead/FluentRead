/**
 * @file tests/videoVadPackedStreaming.test.ts
 * 文件职责：验证 Offscreen Silero VAD 预处理与 speechPacker 紧致窗口打包衔接层的全部正常、纯静音、回退、取消与时间轴回映路径。
 * 主要内容：覆盖 createVadWindowTransform 的单会话懒创建与复用、每窗 reset 隔离、纯静音窗丢弃与 strippedSilenceMs 统计、多段紧致打包与单调 sequence、非取消异常一次性告警与优雅回退、AbortError 透传与dispose 后惰性透传；覆盖 remapTranscribedSegmentsWithSpliceMap 对普通段落、空段落回退文本及逐词 karaoke 时间戳的精确回映。
 * 模块边界：通过依赖注入模拟 SileroVadSession，不依赖真实 ONNX/WASM 模型权重或网络。
 */
import {describe, expect, it, vi} from 'vitest';
import type {SileroVadFrameProbability, SileroVadSession} from '@/src/features/video-subtitle/offscreen/sileroVad';
import {packSpeechAudioWindows, type SpeechSpliceMap} from '@/src/features/video-subtitle/offscreen/speechPacker';
import type {StreamingAudioWindow} from '@/src/features/video-subtitle/offscreen/streamingAudioDecoder';
import {
    createVadWindowTransform,
    remapTranscribedSegmentsWithSpliceMap,
} from '@/src/features/video-subtitle/offscreen/vadPackedStreaming';

const SAMPLE_RATE = 16_000;

function makePcm(durationMs: number, amplitude: number = 0.2): Float32Array {
    const samples = Math.floor((durationMs * SAMPLE_RATE) / 1000);
    return new Float32Array(samples).fill(amplitude);
}

function makeFakeSession(overrides: Partial<SileroVadSession> = {}): SileroVadSession {
    return {
        processChunk: vi.fn(async () => []),
        flush: vi.fn(async () => []),
        reset: vi.fn(),
        dispose: vi.fn(async () => undefined),
        ...overrides,
    };
}

describe('vadPackedStreaming', () => {
    it('懒创建并复用单一 VAD 会话，每窗 reset 后打包语音区间并统计丢弃的纯静音窗', async () => {
        const framesWin0: SileroVadFrameProbability[] = [
            {startMs: 0, endMs: 1_000, probability: 0.9},
            {startMs: 1_000, endMs: 5_000, probability: 0.05},
            {startMs: 5_000, endMs: 6_000, probability: 0.9},
        ];
        let callIndex = 0;
        const session = makeFakeSession({
            processChunk: vi.fn(async () => (callIndex++ === 0 ? framesWin0 : [])),
            flush: vi.fn(async () => []),
        });
        const createSession = vi.fn(async () => session);
        const transform = createVadWindowTransform({
            createSession,
            packOptions: {padMs: 0, minSilenceGapMs: 1_000},
        });

        const win0: StreamingAudioWindow = {
            startMs: 10_000,
            endMs: 16_000,
            pcm: makePcm(6_000, 0.2),
            sequence: 0,
        };
        const res0 = await transform.transform(win0);
        expect(createSession).toHaveBeenCalledTimes(1);
        expect(session.reset).toHaveBeenCalledTimes(1);
        expect(res0.items).toHaveLength(1);
        expect(res0.items[0]!.sequence).toBe(0);
        expect(res0.items[0]!.startMs).toBe(10_000);
        expect(res0.items[0]!.endMs).toBe(16_000);
        expect(res0.items[0]!.spliceMap).toBeDefined();
        expect(res0.strippedMs).toBe(4_000);
        expect(res0.items[0]!.strippedSilenceMs).toBe(4_000);

        // 纯静音窗口应被完全丢弃，且复用同一会话
        const win1: StreamingAudioWindow = {
            startMs: 16_000,
            endMs: 19_000,
            pcm: makePcm(3_000, 0),
            sequence: 1,
        };
        const res1 = await transform.transform(win1);
        expect(createSession).toHaveBeenCalledTimes(1);
        expect(session.reset).toHaveBeenCalledTimes(2);
        expect(res1.items).toEqual([]);
        expect(res1.strippedMs).toBe(3_000);

        // 第三个窗口继续单调递增 sequence（复用 packSpeechAudioWindows 输出多窗分支）
        const multiPacked = packSpeechAudioWindows(
            makePcm(4_000, 0.2),
            [{startMs: 0, endMs: 2_000}, {startMs: 2_500, endMs: 4_000}],
            {padMs: 0, minSilenceGapMs: 100, maxWindowMs: 2_000, sourceOffsetMs: 19_000},
        );
        const multiTransform = createVadWindowTransform({
            createSession: async () => makeFakeSession(),
            packWindows: () => multiPacked,
        });
        const res2 = await multiTransform.transform({
            startMs: 19_000,
            endMs: 23_000,
            pcm: makePcm(4_000, 0.2),
            sequence: 2,
        });
        expect(res2.items.map(item => item.sequence)).toEqual([0, 1]);
        await multiTransform.dispose();

        expect(transform.getStats()).toEqual({
            inputWindows: 2,
            outputWindows: 1,
            droppedSilenceWindows: 1,
            strippedSilenceMs: 7_000,
            fallbackActive: false,
        });

        await transform.dispose();
        await transform.dispose();
        expect(session.dispose).toHaveBeenCalledTimes(1);

        // dispose 后再次调用直接透传原始窗口
        const afterDispose = await transform.transform(win0);
        expect(afterDispose).toEqual({items: [win0], strippedMs: 0});
    });

    it('VAD 初始化或推理失败时仅告警一次并优雅回退原始窗口，AbortError 直接透传', async () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            const win: StreamingAudioWindow = {
                startMs: 0,
                endMs: 2_000,
                pcm: makePcm(2_000, 0.2),
                sequence: 0,
            };

            // 1. 初始化失败
            const initFail = createVadWindowTransform({
                createSession: async () => {
                    throw new Error('wasm init failed');
                },
            });
            expect(await initFail.transform(win)).toEqual({items: [win], strippedMs: 0});
            expect(await initFail.transform(win)).toEqual({items: [win], strippedMs: 0});
            expect(warnSpy).toHaveBeenCalledTimes(1);
            expect(initFail.getStats().fallbackActive).toBe(true);
            await initFail.dispose();

            // 2. 推理失败并释放已创建的 session
            warnSpy.mockClear();
            const badSession = makeFakeSession({
                processChunk: vi.fn(async () => {
                    throw new Error('inference boom');
                }),
            });
            const inferFail = createVadWindowTransform({
                createSession: async () => badSession,
            });
            expect(await inferFail.transform(win)).toEqual({items: [win], strippedMs: 0});
            expect(badSession.dispose).toHaveBeenCalledTimes(1);
            expect(warnSpy).toHaveBeenCalledTimes(1);
            await inferFail.dispose();

            // 3. 预取消 signal 直接抛 AbortError，不触发回退
            const preAborted = new AbortController();
            preAborted.abort();
            const abortTransform = createVadWindowTransform({
                signal: preAborted.signal,
                createSession: async () => makeFakeSession(),
            });
            await expect(abortTransform.transform(win)).rejects.toMatchObject({name: 'AbortError'});
            expect(abortTransform.getStats().fallbackActive).toBe(false);

            // 4. createSession 完成后 signal 已被取消：释放过期会话并抛 AbortError
            const lateController = new AbortController();
            const staleSession = makeFakeSession();
            const lateAbortTransform = createVadWindowTransform({
                createSession: async () => {
                    lateController.abort();
                    return staleSession;
                },
            });
            await expect(lateAbortTransform.transform(win, {signal: lateController.signal})).rejects.toMatchObject({
                name: 'AbortError',
            });
            expect(staleSession.dispose).toHaveBeenCalledTimes(1);

            // 4b. createSession 完成后 transform 已被 dispose（signal 未 abort）：释放会话且抛 AbortError
            let resolveLateSession!: (s: SileroVadSession) => void;
            const disposedSession = makeFakeSession();
            const disposeWhileCreating = createVadWindowTransform({
                createSession: () => new Promise<SileroVadSession>((resolve) => { resolveLateSession = resolve; }),
            });
            const pendingTransform = disposeWhileCreating.transform(win);
            await disposeWhileCreating.dispose();
            resolveLateSession(disposedSession);
            await expect(pendingTransform).rejects.toMatchObject({name: 'AbortError'});
            expect(disposedSession.dispose).toHaveBeenCalledTimes(1);

            // 5. 默认 createSession 分支（无注入）不传 signal 直接走 createSileroVadSession 路径 -> 失败安全回退
            const defaultTransform = createVadWindowTransform();
            const defaultRes = await defaultTransform.transform(win);
            expect(defaultRes).toEqual({items: [win], strippedMs: 0});
            await defaultTransform.dispose();
        } finally {
            warnSpy.mockRestore();
        }
    });

    it('remapTranscribedSegmentsWithSpliceMap 精确回映段落、空段落回退文本与逐词时间戳至 windowStartMs 相对偏移', () => {
        const spliceMap: SpeechSpliceMap = {
            pieces: [
                {packedStartMs: 0, packedEndMs: 1_000, sourceStartMs: 10_000, sourceEndMs: 11_000},
                {packedStartMs: 1_000, packedEndMs: 2_000, sourceStartMs: 15_000, sourceEndMs: 16_000},
            ],
            packedDurationMs: 2_000,
            sourceStartMs: 10_000,
            sourceEndMs: 16_000,
        };

        const mapped = remapTranscribedSegmentsWithSpliceMap(
            [
                {
                    startMs: 100,
                    endMs: 900,
                    text: 'hello world',
                    words: [
                        {text: 'hello', startMs: 100, endMs: 400},
                        {text: 'world', startMs: 450, endMs: 900},
                    ],
                },
                {
                    startMs: 1_200,
                    endMs: 1_800,
                    text: 'after silence',
                },
            ],
            'ignored',
            2_000,
            spliceMap,
            10_000,
        );

        expect(mapped).toEqual([
            {
                startMs: 100,
                endMs: 900,
                text: 'hello world',
                words: [
                    {text: 'hello', startMs: 100, endMs: 400},
                    {text: 'world', startMs: 450, endMs: 900},
                ],
            },
            {
                startMs: 5_200,
                endMs: 5_800,
                text: 'after silence',
            },
        ]);

        // 无 segments 时回退整段 fallbackText
        const fallback = remapTranscribedSegmentsWithSpliceMap(
            undefined,
            'full fallback',
            1_000,
            spliceMap,
            10_000,
        );
        expect(fallback).toEqual([
            {startMs: 0, endMs: 1_000, text: 'full fallback'},
        ]);
    });

    it('uses shared Silero VAD session lifecycle when createSession is omitted (abort, error dispose, normal dispose)', async () => {
        const sileroMod = await import('@/src/features/video-subtitle/offscreen/sileroVad');
        const sharedSession = makeFakeSession({
            processChunk: vi.fn(async () => [{startMs: 0, endMs: 1_000, probability: 0.9}]),
        });
        const acquireSpy = vi.spyOn(sileroMod, 'acquireSharedSileroVadSession');
        const releaseSpy = vi.spyOn(sileroMod, 'releaseSharedSileroVadSession').mockImplementation(() => undefined);
        const disposeSpy = vi.spyOn(sileroMod, 'disposeSharedSileroVadSession').mockResolvedValue(undefined);

        try {
            // 1. Normal acquire + dispose releases shared session
            acquireSpy.mockResolvedValueOnce(sharedSession);
            const t1 = createVadWindowTransform({packOptions: {padMs: 0}});
            await t1.transform({startMs: 0, endMs: 1_000, pcm: makePcm(1_000, 0.2), sequence: 0});
            await t1.dispose();
            expect(releaseSpy).toHaveBeenCalledTimes(1);

            // 2. Abort during create releases shared session
            const ac = new AbortController();
            acquireSpy.mockImplementationOnce(async () => {
                ac.abort();
                return sharedSession;
            });
            const t2 = createVadWindowTransform();
            await expect(t2.transform({startMs: 0, endMs: 1_000, pcm: makePcm(1_000, 0.2), sequence: 0}, {signal: ac.signal})).rejects.toMatchObject({name: 'AbortError'});
            expect(releaseSpy).toHaveBeenCalledTimes(2);

            // 3. Non-abort inference error disposes shared session
            const failing = makeFakeSession({processChunk: vi.fn(async () => { throw new Error('vad boom'); })});
            acquireSpy.mockResolvedValueOnce(failing);
            const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
            const t3 = createVadWindowTransform();
            const fallbackRes = await t3.transform({startMs: 0, endMs: 1_000, pcm: makePcm(1_000, 0.2), sequence: 0});
            expect(fallbackRes.items).toHaveLength(1);
            expect(disposeSpy).toHaveBeenCalledTimes(1);
            warnSpy.mockRestore();
        } finally {
            acquireSpy.mockRestore();
            releaseSpy.mockRestore();
            disposeSpy.mockRestore();
        }
    });
});
