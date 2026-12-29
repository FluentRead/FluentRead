/**
 * @file tests/readAlongStreaming.test.ts
 * 文件职责：验证 Offscreen Kokoro 零拷贝流式合成、ReadAlongStreamPlayer 无缝队列播放、轻量 Port 中继与加权词进度算法。
 * 主要内容：覆盖 `speechProgress.ts` 加权词/标点对齐、`core/messaging/offscreen.ts` Read-Along 严格 shape 守卫、`local-tts` 协议与 Worker `synthesize-stream` Transferable Float32Array 零拷贝回传、`ttsPlayback.ts` `ReadAlongStreamPlayer`（Ahead=2 / Behind=1 / 8 MiB 预算 / 代次竞态取消）、`ttsRoutes.ts` 路由及 `readAlongPortRelay.ts` 后台中继。
 * 模块边界：全部 WebAudio、Worker 与浏览器端口均通过受控测试替身注入，不加载真实 ONNX 模型。
 */
vi.mock('@/src/shared/onnx/resources', async original => ({
    ...await original<typeof import('@/src/shared/onnx/resources')>(),
    paceLocalInference: (operation: () => Promise<unknown>) => operation(),
    paceLocalInitialization: (operation: () => Promise<unknown>) => operation(),
}));

import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    speechTextTokens,
    weightedAudioSpeechProgress,
    weightedTokenDurations,
} from '@/src/core/tts/speechProgress';
import {
    READ_ALONG_PORT_NAME,
    parseOffscreenRequest,
    parseOffscreenResponse,
    parseReadAlongPortCommand,
    parseReadAlongPortEvent,
    type ReadAlongPortEvent,
} from '@/src/core/messaging/offscreen';
import {
    LocalTtsModelNotDownloadedError,
    parseLocalTtsWorkerRequest,
    parseLocalTtsWorkerResponse,
    type LocalTtsStreamChunkPacket,
} from '@/src/features/local-tts/protocol';
import {
    READ_ALONG_GAPLESS_LEAD_SECONDS,
    READ_ALONG_MAX_BUFFER_BYTES,
    createReadAlongStreamPlayer,
    createSelectionTtsPlayer,
    type ReadAlongAudioBufferPort,
    type ReadAlongAudioContextPort,
    type ReadAlongAudioSourceNodePort,
    type SelectionAudioPort,
} from '@/src/app/offscreen/ttsPlayback';
import {createTtsRoutes} from '@/src/app/offscreen/routes/ttsRoutes';
import {createReadAlongPortRelay, type RelayPortLike} from '@/src/app/background/readAlongPortRelay';
import type {OffscreenClient} from '@/src/platform/offscreen/client';

const workerMocks = vi.hoisted(() => ({
    probeWebGpu: vi.fn(async () => ({available: false})),
    fromPretrained: vi.fn(),
    isCached: vi.fn(async () => true),
    removeFiles: vi.fn(async (): Promise<void> => undefined),
}));

vi.mock('@uzen/kokoro-js', () => ({
    KokoroTTS: {from_pretrained: workerMocks.fromPretrained},
    env: {wasmPaths: {}},
}));

vi.mock('@huggingface/transformers-kokoro', () => ({
    env: {
        allowLocalModels: false,
        allowRemoteModels: true,
        useBrowserCache: true,
        useWasmCache: false,
        fetch: globalThis.fetch,
        backends: {onnx: {wasm: {}}},
    },
}));

vi.mock('@/src/shared/onnx/webgpu', () => ({probeWebGpu: workerMocks.probeWebGpu}));
vi.mock('@/src/shared/onnx/wasmBinary', async () => {
    const actual = await vi.importActual<typeof import('@/src/shared/onnx/wasmBinary')>('@/src/shared/onnx/wasmBinary');
    return {
        ...actual,
        configureOnnxWasmBackend: vi.fn(),
        withCompressedWasmBinary: vi.fn(async (_backend: unknown, _url: string, initialize: () => Promise<unknown>) => initialize()),
    };
});
vi.mock('@/src/features/local-tts/offscreen/modelCache', async original => ({
    ...await original<typeof import('@/src/features/local-tts/offscreen/modelCache')>(),
    isLocalTtsModelCached: workerMocks.isCached,
    removeLocalTtsModelFiles: workerMocks.removeFiles,
}));

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe('weighted speech progress estimation', () => {
    it('weights syllables, CJK characters, numbers, and punctuation pauses honestly as estimated', () => {
        expect(weightedTokenDurations([])).toEqual([]);

        const sample = 'Hello, wonderful 2026; test — 你好!';
        const tokens = speechTextTokens(sample);
        const weighted = weightedTokenDurations(tokens, 'həloʊ wʌndərfəl');
        expect(weighted).toHaveLength(tokens.length);
        expect(weighted[0]!.startFraction).toBe(0);
        expect(weighted.at(-1)!.endFraction).toBe(1);

        // 正常推进到单词内部与标点停顿区间。
        const mid = weightedAudioSpeechProgress(sample, 1.0, 4.0, [{startChar: 0, endChar: sample.length, startTime: 0, endTime: 4}], tokens, 'phon');
        expect(mid?.estimated).toBe(true);
        expect(mid!.start).toBeGreaterThanOrEqual(0);
        expect(mid!.end).toBeGreaterThan(mid!.start);

        // 落在标点停顿处保持前一个词 fraction=1（使用相同 phonemes 权重表）。
        const commaSpan = weighted.find(span => !span.token.word && span.token.text.includes(','))!;
        const atComma = weightedAudioSpeechProgress(sample, (commaSpan.startFraction + 0.001) * 4.0, 4.0, [], tokens, 'həloʊ wʌndərfəl');
        expect(atComma).toEqual({start: 0, end: 5, fraction: 1, estimated: true});

        // 覆盖无元音拉丁词（如 "rhythm" 不含 aeiouy -> 走 ?? 1）、短词 <4 字符（lengthBonus=0）与时间超过末尾（?? weighted.at(-1)）。
        const edgeTokens = speechTextTokens('cd my');
        const edgeWeighted = weightedTokenDurations(edgeTokens);
        expect(edgeWeighted.length).toBeGreaterThan(0);
        expect(weightedAudioSpeechProgress('cd my', 2.0, 2.0, [], edgeTokens)).toEqual({start: 3, end: 5, fraction: 1, estimated: true});

        // 前导标点区间停在首个词 fraction=0。
        const leadingPunct = '... Hello';
        const leadingTokens = speechTextTokens(leadingPunct);
        const atLeading = weightedAudioSpeechProgress(leadingPunct, 0.01, 2.0, [], leadingTokens);
        expect(atLeading).toEqual({start: 4, end: 9, fraction: 0, estimated: true});

        // 纯标点句段回退为整段范围。
        expect(weightedAudioSpeechProgress('...', 0.5, 1.0)).toEqual({start: 0, end: 3, fraction: 0.5, estimated: true});

        // 非法参数返回 null。
        expect(weightedAudioSpeechProgress('', 0, 1)).toBeNull();
        expect(weightedAudioSpeechProgress('Hi', -1, 1)).toBeNull();
        expect(weightedAudioSpeechProgress('Hi', 0, 0)).toBeNull();
        expect(weightedAudioSpeechProgress('Hi', 0.5, 1, [{startChar: 5, endChar: 10, startTime: 0, endTime: 1}])).toBeNull();
    });
});

describe('Read-Along offscreen messaging DTO guards', () => {
    it('validates strict shapes for port commands, port events, and offscreen requests', () => {
        expect(READ_ALONG_PORT_NAME).toBe('fluentread-read-along');

        const enqueue = parseReadAlongPortCommand({
            type: 'READ_ALONG_ENQUEUE',
            sessionId: 'sess-1',
            generation: 1,
            utteranceId: '0:0:source',
            text: 'Hello world',
            language: 'en-US',
            voice: 'af_maple',
            speed: 1.25,
        });
        expect(enqueue.type).toBe('READ_ALONG_ENQUEUE');

        const ctrl = parseReadAlongPortCommand({
            type: 'READ_ALONG_CONTROL',
            sessionId: 'sess-1',
            action: 'set-rate',
            generation: 1,
            rate: 1.5,
        });
        expect(ctrl.type).toBe('READ_ALONG_CONTROL');

        const progressEvent = parseReadAlongPortEvent({
            type: 'READ_ALONG_PROGRESS',
            sessionId: 'sess-1',
            generation: 1,
            utteranceId: '0:0:source',
            progress: {start: 0, end: 5, fraction: 0.5, estimated: true},
            currentTime: 0.4,
            duration: 1.2,
        });
        expect(progressEvent.type).toBe('READ_ALONG_PROGRESS');

        const stateEvent = parseReadAlongPortEvent({
            type: 'READ_ALONG_STATE',
            sessionId: 'sess-1',
            generation: 1,
            phase: 'playing',
            activeUtteranceId: '0:0:source',
            backend: 'webgpu',
        });
        expect(stateEvent.type).toBe('READ_ALONG_STATE');

        expect(parseOffscreenRequest('READ_ALONG_ENQUEUE', {
            sessionId: 'sess-1',
            generation: 1,
            utteranceId: '0:0:source',
            text: 'Hi',
            language: 'en',
        }).utteranceId).toBe('0:0:source');
        expect(parseOffscreenResponse('READ_ALONG_ENQUEUE', {success: true, accepted: true, bufferedBytes: 128}).success).toBe(true);
        expect(parseOffscreenRequest('READ_ALONG_CONTROL', {sessionId: 'sess-1', action: 'pause'}).action).toBe('pause');
        expect(parseOffscreenResponse('READ_ALONG_CONTROL', {success: true, applied: true}).success).toBe(true);

        expect(() => parseReadAlongPortCommand({type: 'READ_ALONG_ENQUEUE', sessionId: 's', generation: 0, utteranceId: 'u', text: 'a', language: 'en'})).toThrow();
        expect(() => parseReadAlongPortCommand({type: 'READ_ALONG_ENQUEUE', sessionId: 's', generation: 1, utteranceId: 'u', text: 'a', language: 'en', speed: 5})).toThrow();
        expect(() => parseReadAlongPortEvent({type: 'READ_ALONG_STATE', sessionId: 's', generation: 1, phase: 'bad'})).toThrow();
    });

    it('validates local-tts streaming worker requests and Float32Array responses', () => {
        const req = parseLocalTtsWorkerRequest({
            requestId: 3,
            type: 'synthesize-stream',
            text: 'Stream me',
            voice: 'af_maple',
            speed: 1,
            generation: 2,
            utteranceId: '0:0:source',
        });
        expect(req.type).toBe('synthesize-stream');

        const res = parseLocalTtsWorkerResponse({
            requestId: 3,
            success: true,
            kind: 'chunk',
            generation: 2,
            utteranceId: '0:0:source',
            chunkIndex: 0,
            isFinalChunk: true,
            pcm: new Float32Array([0.1, -0.2]),
            samplingRate: 24_000,
            cue: {startChar: 0, endChar: 9, startTime: 0, endTime: 0.5},
            phonemes: 'striːm miː',
            backend: 'wasm',
        });
        expect(res.pcm).toBeInstanceOf(Float32Array);
        expect(() => parseLocalTtsWorkerResponse({
            requestId: 3,
            success: true,
            kind: 'chunk',
            pcm: [0.1, 0.2],
        })).toThrow();
    });
});

describe('Kokoro worker synthesize-stream zero-copy Transferable Float32Array', () => {
    it('streams Float32Array chunks zero-copy via postMessage transfer list and handles error paths', async () => {
        vi.resetModules();
        vi.stubGlobal('WebAssembly', {...WebAssembly, Suspending: function () {}, promising: function () {}});
        const posted: Array<{message: Record<string, unknown>; transfer?: Transferable[]}> = [];
        const fakeSelf = {
            location: {href: 'chrome-extension://test/offscreen.html'},
            onmessage: undefined as ((event: MessageEvent) => void) | undefined,
            postMessage: vi.fn((message: Record<string, unknown>, transfer?: Transferable[]) => {
                posted.push({message, transfer});
            }),
        };
        vi.stubGlobal('self', fakeSelf);
        workerMocks.probeWebGpu.mockResolvedValue({available: false});
        workerMocks.fromPretrained.mockResolvedValue({
            stream: vi.fn(async function* () {
                yield {text: 'First sentence.', phonemes: 'fɜːrst', audio: {audio: new Float32Array([0.2, -0.3, 0.4]), sampling_rate: 24_000}};
                yield {text: '  Second sentence.  ', audio: {audio: [new Float32Array([0.5]), new Float32Array([-0.5])], sampling_rate: 24_000}};
                yield {text: 'unmatched', audio: {audio: new Float32Array([0.1, 0.2]), sampling_rate: 24_000}};
            }),
            model: {dispose: vi.fn()},
        });

        const {startLocalTtsWorker} = await import('@/src/features/local-tts/offscreen/tts.worker');
        startLocalTtsWorker();

        fakeSelf.onmessage!({
            data: {
                requestId: 11,
                type: 'synthesize-stream',
                text: 'First sentence. Second sentence.',
                voice: 'af_maple',
                speed: 1.1,
                generation: 4,
                utteranceId: '0:0:source',
            },
        } as MessageEvent);
        await vi.waitFor(() => expect(posted.some(item => item.message.kind === 'done')).toBe(true));

        const chunks = posted.filter(item => item.message.kind === 'chunk');
        expect(chunks).toHaveLength(3);
        expect(chunks[0]!.message.isFinalChunk).toBe(false);
        expect(chunks[2]!.message.isFinalChunk).toBe(true);
        // 核验每个分片都携带独立 ArrayBuffer 进入 Transferable 零拷贝列表。
        for (const entry of chunks) {
            const pcm = entry.message.pcm as Float32Array;
            expect(pcm).toBeInstanceOf(Float32Array);
            expect(entry.transfer).toEqual([pcm.buffer]);
        }

        // 错误分支：空文本、无效采样率、NaN 采样、静音与 WebGPU 失败回退。
        posted.length = 0;
        fakeSelf.onmessage!({data: {requestId: 12, type: 'synthesize-stream', text: '   '}} as MessageEvent);
        await vi.waitFor(() => expect(posted).toHaveLength(1));
        expect(posted[0]!.message.success).toBe(false);

        posted.length = 0;
        workerMocks.fromPretrained.mockResolvedValueOnce({
            stream: vi.fn(async function* () {
                yield {text: 'x', audio: {audio: new Float32Array([0, 0]), sampling_rate: 24_000}};
            }),
            model: {dispose: vi.fn()},
        });
        fakeSelf.onmessage!({data: {requestId: 13, type: 'dispose'}} as MessageEvent);
        fakeSelf.onmessage!({data: {requestId: 14, type: 'synthesize-stream', text: 'x'}} as MessageEvent);
        await vi.waitFor(() => expect(posted.some(p => p.message.requestId === 14)).toBe(true));
        expect(posted.find(p => p.message.requestId === 14)!.message.error).toContain('静音');

        posted.length = 0;
        workerMocks.fromPretrained.mockResolvedValueOnce({
            stream: vi.fn(async function* () {
                yield {text: 'x', audio: {audio: new Float32Array([Number.NaN, 0.2]), sampling_rate: 24_000}};
            }),
            model: {dispose: vi.fn()},
        });
        fakeSelf.onmessage!({data: {requestId: 15, type: 'dispose'}} as MessageEvent);
        fakeSelf.onmessage!({data: {requestId: 16, type: 'synthesize-stream', text: 'x'}} as MessageEvent);
        await vi.waitFor(() => expect(posted.some(p => p.message.requestId === 16)).toBe(true));
        expect(posted.find(p => p.message.requestId === 16)!.message.error).toContain('无效音频');

        posted.length = 0;
        workerMocks.fromPretrained.mockResolvedValueOnce({
            stream: vi.fn(async function* () {
                yield {text: 'x', audio: {audio: new Float32Array([0.1]), sampling_rate: -1}};
            }),
            model: {dispose: vi.fn()},
        });
        fakeSelf.onmessage!({data: {requestId: 17, type: 'dispose'}} as MessageEvent);
        fakeSelf.onmessage!({data: {requestId: 18, type: 'synthesize-stream', text: 'x'}} as MessageEvent);
        await vi.waitFor(() => expect(posted.some(p => p.message.requestId === 18)).toBe(true));
        expect(posted.find(p => p.message.requestId === 18)!.message.error).toContain('采样率');

        // 空流返回静音错误。
        posted.length = 0;
        workerMocks.fromPretrained.mockResolvedValueOnce({
            stream: vi.fn(async function* () { /* empty */ }),
            model: {dispose: vi.fn()},
        });
        fakeSelf.onmessage!({data: {requestId: 19, type: 'dispose'}} as MessageEvent);
        fakeSelf.onmessage!({data: {requestId: 20, type: 'synthesize-stream', text: 'x'}} as MessageEvent);
        await vi.waitFor(() => expect(posted.some(p => p.message.requestId === 20)).toBe(true));
        expect(posted.find(p => p.message.requestId === 20)!.message.error).toContain('静音');
    });

    it('reuses singleton Worker in synthesizeLocalTtsStream and enforces cancellation/guards', async () => {
        vi.resetModules();
        workerMocks.isCached.mockResolvedValue(true);
        const createdWorkers: Array<{postMessage: ReturnType<typeof vi.fn>; terminate: ReturnType<typeof vi.fn>; onmessage?: (e: MessageEvent) => void}> = [];
        class FakeWorker {
            onmessage?: (e: MessageEvent) => void;
            onerror?: (e: ErrorEvent) => void;
            postMessage = vi.fn((msg: {requestId: number; type: string; generation?: number; utteranceId?: string}) => {
                queueMicrotask(() => {
                    if (msg.utteranceId === 'bad-chunk') {
                        this.onmessage?.({data: {requestId: msg.requestId, success: true, kind: 'chunk'}} as MessageEvent);
                        return;
                    }
                    if (msg.utteranceId === 'minimal-chunk') {
                        this.onmessage?.({
                            data: {
                                requestId: msg.requestId,
                                success: true,
                                kind: 'chunk',
                                chunkIndex: 0,
                                pcm: new Float32Array([0.1, -0.1]),
                                samplingRate: 24_000,
                                cue: {startChar: 0, endChar: 2, startTime: 0, endTime: 0.1},
                            },
                        } as MessageEvent);
                        this.onmessage?.({
                            data: {requestId: msg.requestId, success: true, kind: 'done'},
                        } as MessageEvent);
                        return;
                    }
                    if (msg.utteranceId === 'retry-gpu-then-cpu') {
                        if (createdWorkers.length === 1) {
                            this.onmessage?.({
                                data: {requestId: msg.requestId, success: false, retryWithCpu: true, error: 'gpu failed'},
                            } as MessageEvent);
                            return;
                        }
                        this.onmessage?.({
                            data: {
                                requestId: msg.requestId,
                                success: true,
                                kind: 'chunk',
                                generation: msg.generation ?? 1,
                                utteranceId: msg.utteranceId,
                                chunkIndex: 0,
                                isFinalChunk: true,
                                pcm: new Float32Array([0.2, -0.2]),
                                samplingRate: 24_000,
                                cue: {startChar: 0, endChar: 3, startTime: 0, endTime: 0.1},
                                backend: 'wasm',
                            },
                        } as MessageEvent);
                        this.onmessage?.({
                            data: {requestId: msg.requestId, success: true, kind: 'done', backend: 'wasm'},
                        } as MessageEvent);
                        return;
                    }
                    if (msg.utteranceId === 'cancel-mid-stream') {
                        this.onmessage?.({
                            data: {
                                requestId: msg.requestId,
                                success: true,
                                kind: 'chunk',
                                generation: msg.generation ?? 1,
                                utteranceId: msg.utteranceId,
                                chunkIndex: 0,
                                pcm: new Float32Array([0.2, -0.2]),
                                samplingRate: 24_000,
                                cue: {startChar: 0, endChar: 3, startTime: 0, endTime: 0.1},
                            },
                        } as MessageEvent);
                        setTimeout(() => {
                            this.onmessage?.({
                                data: {
                                    requestId: msg.requestId,
                                    success: true,
                                    kind: 'chunk',
                                    generation: msg.generation ?? 1,
                                    utteranceId: msg.utteranceId,
                                    chunkIndex: 1,
                                    pcm: new Float32Array([0.2, -0.2]),
                                    samplingRate: 24_000,
                                    cue: {startChar: 3, endChar: 6, startTime: 0.1, endTime: 0.2},
                                },
                            } as MessageEvent);
                            this.onmessage?.({
                                data: {requestId: msg.requestId, success: true, kind: 'done', backend: 'wasm'},
                            } as MessageEvent);
                        }, 15);
                        return;
                    }
                    if (msg.utteranceId === 'empty-stream') {
                        this.onmessage?.({data: {requestId: msg.requestId, success: true, kind: 'done', backend: 'wasm'}} as MessageEvent);
                        return;
                    }
                    this.onmessage?.({
                        data: {
                            requestId: msg.requestId,
                            success: true,
                            kind: 'chunk',
                            generation: msg.generation ?? 1,
                            utteranceId: msg.utteranceId ?? 'u',
                            chunkIndex: 0,
                            isFinalChunk: true,
                            pcm: new Float32Array([0.3, -0.3]),
                            samplingRate: 24_000,
                            cue: {startChar: 0, endChar: 5, startTime: 0, endTime: 0.2},
                            phonemes: 'p',
                            backend: 'wasm',
                        },
                    } as MessageEvent);
                    this.onmessage?.({
                        data: {requestId: msg.requestId, success: true, kind: 'done', backend: 'wasm'},
                    } as MessageEvent);
                });
            });
            terminate = vi.fn();
            constructor() { createdWorkers.push(this); }
        }
        vi.stubGlobal('Worker', FakeWorker);
        vi.stubGlobal('window', {
            location: {href: 'chrome-extension://test/offscreen.html'},
            setTimeout: globalThis.setTimeout.bind(globalThis),
            clearTimeout: globalThis.clearTimeout.bind(globalThis),
        });

        const ttsMod = await import('@/src/features/local-tts/offscreen/tts');
        const received: LocalTtsStreamChunkPacket[] = [];
        const res = await ttsMod.synthesizeLocalTtsStream(
            {text: 'Hello', language: 'en-US', generation: 1, utteranceId: '0:0:source'},
            (packet) => received.push(packet),
        );
        expect(res).toEqual({voice: 'af_maple', backend: 'wasm', chunks: 1});
        expect(received).toHaveLength(1);
        expect(createdWorkers).toHaveLength(1);

        // 再次调用复用同一单例 Worker，零重复加载 343 MB 模型。
        await ttsMod.synthesizeLocalTtsStream(
            {text: 'World', language: 'en-US', generation: 1, utteranceId: '0:1:source'},
            () => undefined,
        );
        expect(createdWorkers).toHaveLength(1);

        // 非法分片与空流均报错。
        await expect(ttsMod.synthesizeLocalTtsStream(
            {text: 'Bad', language: 'en-US', generation: 1, utteranceId: 'bad-chunk'},
            () => undefined,
        )).rejects.toThrow('缺少必要字段');
        await expect(ttsMod.synthesizeLocalTtsStream(
            {text: 'Empty', language: 'en-US', generation: 1, utteranceId: 'empty-stream'},
            () => undefined,
        )).rejects.toThrow('未返回音频');

        // 已中止信号与不支持语言、未下载模型守卫。
        const aborted = new AbortController();
        aborted.abort();
        await expect(ttsMod.synthesizeLocalTtsStream(
            {text: 'Hi', language: 'en-US', generation: 1, utteranceId: 'u'},
            () => undefined,
            aborted.signal,
        )).rejects.toThrow('取消');
        await expect(ttsMod.synthesizeLocalTtsStream(
            {text: 'Bonjour', language: 'fr-FR', generation: 1, utteranceId: 'u'},
            () => undefined,
        )).rejects.toThrow('暂不支持');
        ttsMod.disposeLocalTtsWorker();
        workerMocks.isCached.mockResolvedValueOnce(false);
        await expect(ttsMod.synthesizeLocalTtsStream(
            {text: 'Hi', language: 'en-US', generation: 1, utteranceId: 'u'},
            () => undefined,
        )).rejects.toThrow('尚未下载');

        // 缺少可选字段（generation / utteranceId / phonemes / backend）时使用默认值。
        const minimalReceived: LocalTtsStreamChunkPacket[] = [];
        const minimalRes = await ttsMod.synthesizeLocalTtsStream(
            {text: 'Min', language: 'en-US', generation: 1, utteranceId: 'minimal-chunk'},
            (packet) => minimalReceived.push(packet),
        );
        expect(minimalRes.chunks).toBe(1);
        expect(minimalReceived[0]?.generation).toBe(1);
        expect(minimalReceived[0]?.utteranceId).toBe(String(minimalReceived[0]?.requestId));

        // 缓存检查返回后中途取消（冷 Worker 下异步微任务后静默置位 aborted）。
        ttsMod.disposeLocalTtsWorker();
        const silentLateSignal = {aborted: false, addEventListener: vi.fn(), removeEventListener: vi.fn()};
        workerMocks.isCached.mockImplementationOnce(async () => {
            await Promise.resolve();
            silentLateSignal.aborted = true;
            return true;
        });
        await expect(ttsMod.synthesizeLocalTtsStream(
            {text: 'Late', language: 'en-US', generation: 1, utteranceId: 'u'},
            () => undefined,
            silentLateSignal as unknown as AbortSignal,
        )).rejects.toThrow('取消');

        // 流式返回首片后静默置位 aborted（覆盖 onChunk 内丢弃后续分片与 runSerial 后抛中止错误）。
        const silentMidSignal = {aborted: false, addEventListener: vi.fn(), removeEventListener: vi.fn()};
        const silentMidChunks: LocalTtsStreamChunkPacket[] = [];
        await expect(ttsMod.synthesizeLocalTtsStream(
            {text: 'SilentMid', language: 'en-US', speed: 1.2, generation: 1, utteranceId: 'cancel-mid-stream'},
            (packet) => {
                silentMidChunks.push(packet);
                silentMidSignal.aborted = true;
            },
            silentMidSignal as unknown as AbortSignal,
        )).rejects.toThrow('取消');
        expect(silentMidChunks).toHaveLength(1);

        // 缓存检查返回后中途 disposeLocalTtsWorker（覆盖 generation !== cancellationGeneration）。
        ttsMod.disposeLocalTtsWorker();
        workerMocks.isCached.mockImplementationOnce(async () => {
            ttsMod.disposeLocalTtsWorker();
            return true;
        });
        await expect(ttsMod.synthesizeLocalTtsStream(
            {text: 'Gen', language: 'en-US', generation: 1, utteranceId: 'u'},
            () => undefined,
        )).rejects.toThrow('取消');

        // 流式返回首片后中途 disposeLocalTtsWorker（覆盖 onChunk 内 generation !== cancellationGeneration）。
        const disposedChunks: LocalTtsStreamChunkPacket[] = [];
        await expect(ttsMod.synthesizeLocalTtsStream(
            {text: 'Disp', language: 'en-US', generation: 1, utteranceId: 'cancel-mid-stream'},
            (packet) => {
                disposedChunks.push(packet);
                ttsMod.disposeLocalTtsWorker();
            },
        )).rejects.toThrow('取消');
        expect(disposedChunks).toHaveLength(1);

        // 首片前触发 GPU->CPU 自动回退（覆盖 canRetry: () => receivedChunks === 0）。
        ttsMod.disposeLocalTtsWorker();
        createdWorkers.length = 0;
        const retryRes = await ttsMod.synthesizeLocalTtsStream(
            {text: 'Retry', language: 'en-US', generation: 1, utteranceId: 'retry-gpu-then-cpu'},
            () => undefined,
        );
        expect(retryRes).toEqual({voice: 'af_maple', backend: 'wasm', chunks: 1});
        expect(createdWorkers.length).toBeGreaterThanOrEqual(2);

        // 正在清除模型时拒绝流式合成。
        let finishRemove!: () => void;
        workerMocks.removeFiles.mockImplementationOnce(() => new Promise<void>(resolve => { finishRemove = resolve; }));
        const removing = ttsMod.removeLocalTtsModel();
        await expect(ttsMod.synthesizeLocalTtsStream(
            {text: 'Busy', language: 'en-US', generation: 1, utteranceId: 'u'},
            () => undefined,
        )).rejects.toThrow('正在清除');
        finishRemove();
        await removing;

        // streamAudioCache 16 条上限淘汰、重复命中、超大块跳过缓存与租约 evict 回调。
        const {sharedLocalModelResidency} = await import('@/src/shared/onnx/modelResidency');
        ttsMod.acquireLocalTtsLease('test-lease-1', 60_000);
        ttsMod.releaseLocalTtsLease('test-lease-1');
        ttsMod.acquireLocalTtsLease('test-lease-2');
        ttsMod.releaseLocalTtsLease('test-lease-2');
        expect(sharedLocalModelResidency.evictIdle(0)).toBeGreaterThanOrEqual(0);
        const replayChunks: LocalTtsStreamChunkPacket[] = [];
        for (let i = 0; i < 18; i += 1) {
            await ttsMod.synthesizeLocalTtsStream(
                {text: `evict-${i}`, language: 'en-US', generation: 1, utteranceId: `ev-${i}`},
                () => undefined,
            );
        }
        const hitRes = await ttsMod.synthesizeLocalTtsStream(
            {text: 'evict-17', language: 'en-US', generation: 2, utteranceId: 'ev-hit'},
            (packet) => replayChunks.push(packet),
        );
        expect(hitRes.chunks).toBe(1);
        expect(replayChunks).toHaveLength(1);
        expect(replayChunks[0]?.generation).toBe(2);

        // Oversize (>8 MiB) PCM chunk disables caching cleanly without failing playback.
        const oversizeChunks: LocalTtsStreamChunkPacket[] = [];
        const oversizeWorker = createdWorkers.at(-1)!;
        const origPost = (oversizeWorker.postMessage as (message: Record<string, unknown>) => void).bind(oversizeWorker);
        oversizeWorker.postMessage = vi.fn((message: Record<string, unknown>) => {
            if (message.type === 'synthesize-stream' && message.text === 'oversize-stream') {
                const requestId = message.requestId as number;
                queueMicrotask(() => {
                    oversizeWorker.onmessage?.({
                        data: {
                            requestId,
                            success: true,
                            kind: 'chunk',
                            generation: message.generation,
                            utteranceId: message.utteranceId,
                            chunkIndex: 0,
                            isFinalChunk: true,
                            pcm: new Float32Array(2 * 1024 * 1024 + 16),
                            samplingRate: 24_000,
                            cue: {startChar: 0, endChar: 4, startTime: 0, endTime: 1},
                            backend: 'wasm',
                        },
                    } as MessageEvent);
                    oversizeWorker.onmessage?.({
                        data: {requestId, success: true, kind: 'done', generation: message.generation, utteranceId: message.utteranceId, backend: 'wasm'},
                    } as MessageEvent);
                });
                return;
            }
            origPost(message);
        }) as typeof oversizeWorker.postMessage;
        const overRes = await ttsMod.synthesizeLocalTtsStream(
            {text: 'oversize-stream', language: 'en-US', generation: 1, utteranceId: 'ov-1'},
            (packet) => oversizeChunks.push(packet),
        );
        expect(overRes.chunks).toBe(1);
        expect(oversizeChunks).toHaveLength(1);

        // Byte-budget eviction (two 5 MiB streams) + replay hit with phonemes & backend + whitespace-only text (cacheKey === null).
        const origPost2 = (oversizeWorker.postMessage as (message: Record<string, unknown>) => void).bind(oversizeWorker);
        oversizeWorker.postMessage = vi.fn((message: Record<string, unknown>) => {
            if (message.type === 'synthesize-stream' && typeof message.text === 'string' && message.text.startsWith('big5-')) {
                const requestId = message.requestId as number;
                queueMicrotask(() => {
                    oversizeWorker.onmessage?.({
                        data: {
                            requestId,
                            success: true,
                            kind: 'chunk',
                            generation: message.generation,
                            utteranceId: message.utteranceId,
                            chunkIndex: 0,
                            isFinalChunk: true,
                            pcm: new Float32Array(1_250_000),
                            samplingRate: 24_000,
                            cue: {startChar: 0, endChar: 4, startTime: 0, endTime: 1},
                            phonemes: 'ph-big',
                            backend: 'wasm',
                        },
                    } as MessageEvent);
                    oversizeWorker.onmessage?.({
                        data: {requestId, success: true, kind: 'done', generation: message.generation, utteranceId: message.utteranceId, backend: 'wasm'},
                    } as MessageEvent);
                });
                return;
            }
            origPost2(message);
        }) as typeof oversizeWorker.postMessage;
        await ttsMod.synthesizeLocalTtsStream({text: 'big5-a', language: 'en-US', generation: 1, utteranceId: 'b5a'}, () => undefined);
        await ttsMod.synthesizeLocalTtsStream({text: 'big5-b', language: 'en-US', generation: 1, utteranceId: 'b5b'}, () => undefined);
        const b5Replay: LocalTtsStreamChunkPacket[] = [];
        await ttsMod.synthesizeLocalTtsStream({text: 'big5-b', language: 'en-US', generation: 3, utteranceId: 'b5b-hit'}, (p) => b5Replay.push(p));
        expect(b5Replay[0]?.phonemes).toBe('ph-big');
        expect(b5Replay[0]?.backend).toBe('wasm');

        // Replay hit without phonemes or backend fields exercises false branches cleanly.
        const origPost3 = (oversizeWorker.postMessage as (message: Record<string, unknown>) => void).bind(oversizeWorker);
        oversizeWorker.postMessage = vi.fn((message: Record<string, unknown>) => {
            if (message.type === 'synthesize-stream' && message.text === 'minimal-replay') {
                const requestId = message.requestId as number;
                queueMicrotask(() => {
                    oversizeWorker.onmessage?.({
                        data: {
                            requestId,
                            success: true,
                            kind: 'chunk',
                            generation: message.generation,
                            utteranceId: message.utteranceId,
                            chunkIndex: 0,
                            isFinalChunk: true,
                            pcm: new Float32Array([0.1, 0.2]),
                            samplingRate: 24_000,
                            cue: {startChar: 0, endChar: 4, startTime: 0, endTime: 0.1},
                        },
                    } as MessageEvent);
                    oversizeWorker.onmessage?.({
                        data: {requestId, success: true, kind: 'done', generation: message.generation, utteranceId: message.utteranceId},
                    } as MessageEvent);
                });
                return;
            }
            origPost3(message);
        }) as typeof oversizeWorker.postMessage;
        await ttsMod.synthesizeLocalTtsStream({text: 'minimal-replay', language: 'en-US', generation: 1, utteranceId: 'mr1'}, () => undefined);
        const mrReplay: LocalTtsStreamChunkPacket[] = [];
        await ttsMod.synthesizeLocalTtsStream({text: 'minimal-replay', language: 'en-US', generation: 2, utteranceId: 'mr2'}, (p) => mrReplay.push(p));
        expect(mrReplay[0]?.phonemes).toBeUndefined();
        expect(mrReplay[0]?.backend).toBeUndefined();

        // Whitespace-only text bypasses stream cache cleanly (cacheKey === null) and exercises immediateFirstChunk + non-finite speed fallback.
        const blankRes = await ttsMod.synthesizeLocalTtsStream({text: '   ', language: 'en-US', speed: Number.NaN, generation: 1, utteranceId: 'blank', immediateFirstChunk: true}, () => undefined);
        expect(blankRes.chunks).toBe(1);

        ttsMod.disposeLocalTtsWorker();
    });
});

function createFakeAudioContext(options: {failResume?: boolean; failClose?: boolean} = {}) {
    let currentTime = 1.0;
    let state: 'suspended' | 'running' | 'closed' = 'running';
    const sources: Array<ReadAlongAudioSourceNodePort & {startedAt?: number; stopped: boolean; disconnected: boolean}> = [];
    const ctx: ReadAlongAudioContextPort & {
        setTime(t: number): void;
        setState(s: 'suspended' | 'running' | 'closed'): void;
        sources: typeof sources;
    } = {
        get currentTime() { return currentTime; },
        get state() { return state; },
        destination: {kind: 'dest'},
        sources,
        setTime(t: number) { currentTime = t; },
        setState(s) { state = s; },
        createBuffer(_channels, length, sampleRate): ReadAlongAudioBufferPort {
            return {
                length,
                sampleRate,
                duration: length / sampleRate,
                copyToChannel: vi.fn(),
            };
        },
        createBufferSource() {
            const node: ReadAlongAudioSourceNodePort & {startedAt?: number; stopped: boolean; disconnected: boolean} = {
                buffer: null,
                playbackRate: {value: 1},
                onended: null,
                stopped: false,
                disconnected: false,
                connect: vi.fn(),
                disconnect() { this.disconnected = true; },
                start(when?: number) { this.startedAt = when; },
                stop() { this.stopped = true; },
            };
            sources.push(node);
            return node;
        },
        async suspend() { state = 'suspended'; },
        async resume() {
            if (options.failResume) throw new Error('resume denied');
            state = 'running';
        },
        async close() {
            state = 'closed';
            if (options.failClose) throw new Error('close failed');
        },
    };
    return ctx;
}

describe('ReadAlongStreamPlayer, Offscreen ttsRoutes & background port relay', () => {
    it('schedules Gapless AudioBuffer queue with Ahead=2 / Behind=1 <= 8MiB, handles seek race, pause/resume/rate/stop', async () => {
        vi.useFakeTimers();
        const ctx = createFakeAudioContext();
        const events: ReadAlongPortEvent[] = [];

        const player = createReadAlongStreamPlayer({
            createAudioContext: () => {
                if (ctx.state === 'closed') ctx.setState('running');
                return ctx;
            },
            progressIntervalMs: 50,
            synthesizeStream: async (req, onChunk) => {
                if (req.utteranceId === 'fail-u') throw new LocalTtsModelNotDownloadedError();
                if (req.utteranceId === 'fail-str') throw 'raw-synth-error';
                if (req.utteranceId === 'no-progress') {
                    onChunk({
                        requestId: 1,
                        generation: req.generation,
                        utteranceId: req.utteranceId,
                        chunkIndex: 0,
                        isFinalChunk: true,
                        pcm: new Float32Array(12_000).fill(0.2),
                        samplingRate: 24_000,
                        cue: {startChar: 99, endChar: 100, startTime: 0, endTime: 0.5},
                    });
                    return {voice: 'af_maple', chunks: 1};
                }
                if (req.utteranceId === 'half-budget-1' || req.utteranceId === 'half-budget-2') {
                    onChunk({
                        requestId: 1,
                        generation: req.generation,
                        utteranceId: req.utteranceId,
                        chunkIndex: 0,
                        isFinalChunk: true,
                        pcm: new Float32Array(READ_ALONG_MAX_BUFFER_BYTES / 4 - 16),
                        samplingRate: 24_000,
                        cue: {startChar: 0, endChar: req.text.length, startTime: 0, endTime: 1},
                        backend: 'wasm',
                    });
                    return {voice: 'af_maple', backend: 'wasm', chunks: 1};
                }
                if (req.utteranceId === 'full-budget') {
                    onChunk({
                        requestId: 1,
                        generation: req.generation,
                        utteranceId: req.utteranceId,
                        chunkIndex: 0,
                        isFinalChunk: true,
                        pcm: new Float32Array(READ_ALONG_MAX_BUFFER_BYTES / 4),
                        samplingRate: 24_000,
                        cue: {startChar: 0, endChar: req.text.length, startTime: 0, endTime: 1},
                        backend: 'wasm',
                    });
                    return {voice: 'af_maple', backend: 'wasm', chunks: 1};
                }
                if (req.utteranceId === 'huge-u') {
                    onChunk({
                        requestId: 1,
                        generation: req.generation,
                        utteranceId: req.utteranceId,
                        chunkIndex: 0,
                        isFinalChunk: true,
                        pcm: new Float32Array(READ_ALONG_MAX_BUFFER_BYTES / 4 + 10),
                        samplingRate: 24_000,
                        cue: {startChar: 0, endChar: req.text.length, startTime: 0, endTime: 1},
                        backend: 'webgpu',
                    });
                    return {voice: 'af_maple', backend: 'webgpu', chunks: 1};
                }
                const pcm1 = new Float32Array(12_000).fill(0.2); // 0.5s @ 24kHz = 48 KB
                const pcm2 = new Float32Array(12_000).fill(0.2); // 0.5s @ 24kHz = 48 KB
                onChunk({
                    requestId: 1,
                    generation: req.generation,
                    utteranceId: req.utteranceId,
                    chunkIndex: 0,
                    isFinalChunk: false,
                    pcm: pcm1,
                    samplingRate: 24_000,
                    cue: {startChar: 0, endChar: 5, startTime: 0, endTime: 0.5},
                    backend: 'webgpu',
                });
                onChunk({
                    requestId: 1,
                    generation: req.generation,
                    utteranceId: req.utteranceId,
                    chunkIndex: 1,
                    isFinalChunk: true,
                    pcm: pcm2,
                    samplingRate: 24_000,
                    cue: {startChar: 5, endChar: req.text.length, startTime: 0.5, endTime: 1.0},
                    backend: 'webgpu',
                });
                return {voice: 'af_maple', backend: 'webgpu', chunks: 2};
            },
            emitEvent: (e) => events.push(e),
        });

        const res = await player.enqueue({
            type: 'READ_ALONG_ENQUEUE',
            sessionId: 's1',
            generation: 1,
            utteranceId: '0:0:source',
            text: 'Hello world',
            language: 'en-US',
            speed: 1,
        });
        expect(res.accepted).toBe(true);
        expect(ctx.sources).toHaveLength(2);
        // 无缝衔接：第二块紧贴第一块结束点。
        expect(ctx.sources[0]!.startedAt).toBeCloseTo(1.0 + READ_ALONG_GAPLESS_LEAD_SECONDS, 5);
        expect(ctx.sources[1]!.startedAt).toBeCloseTo(1.0 + READ_ALONG_GAPLESS_LEAD_SECONDS + 0.5, 5);

        // 推进媒体时钟并触发进度事件。
        ctx.setTime(1.2);
        vi.advanceTimersByTime(60);
        expect(events.some(e => e.type === 'READ_ALONG_PROGRESS')).toBe(true);

        // 暂停、调速、恢复与过期 generation 控制忽略。
        expect(await player.control({type: 'READ_ALONG_CONTROL', sessionId: 's1', action: 'pause', generation: 0})).toBe(false);
        expect(await player.control({type: 'READ_ALONG_CONTROL', sessionId: 's1', action: 'pause', generation: 1})).toBe(true);
        expect(await player.control({type: 'READ_ALONG_CONTROL', sessionId: 's1', action: 'pause', generation: 1})).toBe(false);
        expect(await player.control({type: 'READ_ALONG_CONTROL', sessionId: 's1', action: 'set-rate', generation: 1, rate: 1.5})).toBe(true);
        expect(await player.control({type: 'READ_ALONG_CONTROL', sessionId: 's1', action: 'set-rate', generation: 1, rate: 1.5})).toBe(true);
        expect(ctx.sources[0]!.playbackRate.value).toBe(1.5);
        expect(await player.control({type: 'READ_ALONG_CONTROL', sessionId: 's1', action: 'set-rate', generation: 1})).toBe(false);
        expect(await player.control({type: 'READ_ALONG_CONTROL', sessionId: 's1', action: 'resume', generation: 1})).toBe(true);
        expect(await player.control({type: 'READ_ALONG_CONTROL', sessionId: 's1', action: 'resume', generation: 1})).toBe(false);

        // 播放完毕触发 Behind=1 回收与 ended 状态（覆盖 disconnect 异常容错）；调速会重排后续分片节点，因此第 2 块对应最新节点。
        const bytesBeforeEvict = player.getBufferedBytes();
        const rescheduledSecond = ctx.sources[2]!;
        expect(rescheduledSecond.playbackRate.value).toBe(1.5);
        expect(rescheduledSecond.startedAt).toBeCloseTo(1.2 + (1.0 + READ_ALONG_GAPLESS_LEAD_SECONDS + 0.5 - 1.2) / 1.5, 5);
        ctx.sources[1]!.onended?.(); // 旧节点已停用，不应影响队列
        expect(player.getBufferedBytes()).toBe(bytesBeforeEvict);
        ctx.sources[0]!.disconnect = () => { throw new Error('already disconnected'); };
        ctx.sources[0]!.onended?.();
        expect(player.getBufferedBytes()).toBe(bytesBeforeEvict); // Behind=1 保留 1 块
        rescheduledSecond.onended?.();
        expect(player.getBufferedBytes()).toBe(bytesBeforeEvict / 2); // 超过 Behind=1 立即回收前一块
        expect(events.at(-1)).toMatchObject({type: 'READ_ALONG_STATE', phase: 'ended'});

        // 过期代次被静默拒绝。
        expect((await player.enqueue({
            type: 'READ_ALONG_ENQUEUE',
            sessionId: 's1',
            generation: 0,
            utteranceId: 'stale',
            text: 'Stale',
            language: 'en-US',
        })).accepted).toBe(false);

        // AudioContext 处于 suspended 时自动 resume；stop/disconnect 异常容错。
        await ctx.suspend();
        await player.enqueue({
            type: 'READ_ALONG_ENQUEUE',
            sessionId: 's1',
            generation: 2,
            utteranceId: '0:2:source',
            text: 'Resume me',
            language: 'en-US',
        });
        expect(ctx.state).toBe('running');
        ctx.sources.at(-1)!.stop = () => { throw new Error('stopped'); };
        ctx.sources.at(-1)!.disconnect = () => { throw new Error('disconnected'); };

        // 超 8 MiB 单块被拦截不涨内存；合成异常上抛 error 事件携带 errorCode。
        await player.enqueue({
            type: 'READ_ALONG_ENQUEUE',
            sessionId: 's1',
            generation: 3,
            utteranceId: 'huge-u',
            text: 'Huge',
            language: 'en-US',
        });
        expect(player.getBufferedBytes()).toBe(0);

        const failRes = await player.enqueue({
            type: 'READ_ALONG_ENQUEUE',
            sessionId: 's1',
            generation: 4,
            utteranceId: 'fail-u',
            text: 'Fail',
            language: 'en-US',
        });
        expect(failRes.accepted).toBe(false);
        expect(events.at(-1)).toMatchObject({
            type: 'READ_ALONG_STATE',
            phase: 'error',
            errorCode: 'local-tts-model-not-downloaded',
        });

        // 并发 Ahead=2 满额拒绝、在途代次切换竞态、behind 淘汰腾空间、满额预算拒绝、非 Error 抛出与异常 close/resume 容错。
        await player.enqueue({type: 'READ_ALONG_ENQUEUE', sessionId: 's1', generation: 5, utteranceId: 'fail-str', text: 'Raw', language: 'en-US'});
        expect(events.at(-1)).toMatchObject({type: 'READ_ALONG_STATE', phase: 'error', error: 'raw-synth-error'});

        // 无进度映射分片（cue 越界）+ 无 backend 字段 + 已结束源触发过期 onended 守卫。
        await player.enqueue({type: 'READ_ALONG_ENQUEUE', sessionId: 's1', generation: 6, utteranceId: 'no-progress', text: 'Hi', language: 'en-US'});
        const staleOnEnded = ctx.sources.at(-1)!.onended;
        // 紧接着切到新代次，使旧源的 onended 成为过期回调。
        await player.enqueue({type: 'READ_ALONG_ENQUEUE', sessionId: 's1', generation: 7, utteranceId: 'half-budget-1', text: 'Big1', language: 'en-US'});
        staleOnEnded?.();
        // 第一块播放完毕进入 behind，紧接着第二块逼近 8 MiB -> 自动淘汰 behind 腾出空间并接受。
        ctx.sources.at(-1)!.onended?.();
        const evictedRes = await player.enqueue({type: 'READ_ALONG_ENQUEUE', sessionId: 's1', generation: 7, utteranceId: 'half-budget-2', text: 'Big2', language: 'en-US'});
        expect(evictedRes.accepted).toBe(true);

        // 恰好占满 8 MiB 预算后，后续同代次入队被立即拒绝。
        await player.enqueue({type: 'READ_ALONG_ENQUEUE', sessionId: 's1', generation: 8, utteranceId: 'full-budget', text: 'Full', language: 'en-US'});
        const overBudgetRes = await player.enqueue({type: 'READ_ALONG_ENQUEUE', sessionId: 's1', generation: 8, utteranceId: '0:0:source', text: 'Blocked', language: 'en-US'});
        expect(overBudgetRes.accepted).toBe(false);

        // AudioContext closed 后自动重建（覆盖 ensureContext 中 state === 'closed' 分支），同代次续入队覆盖 scheduled.length > 0 分支。
        ctx.setState('closed');
        await player.enqueue({type: 'READ_ALONG_ENQUEUE', sessionId: 's1', generation: 9, utteranceId: '0:0:source', text: 'Reopen', language: 'en-US'});
        expect(ctx.state).toBe('running');
        const appended = await player.enqueue({type: 'READ_ALONG_ENQUEUE', sessionId: 's1', generation: 9, utteranceId: '0:1:source', text: 'Second queued', language: 'en-US'});
        expect(appended.accepted).toBe(true);

        // 并发 Ahead=2、无 context pause/resume、resume/close 拒绝吞并与在途中止竞态。
        const failingCtx = createFakeAudioContext({failResume: true, failClose: true});
        const releases: Array<() => void> = [];
        const slowPlayer = createReadAlongStreamPlayer({
            createAudioContext: () => failingCtx,
            synthesizeStream: async (req, onChunk) => {
                if (req.utteranceId === 'abort-reject') {
                    await new Promise<void>(resolve => { releases.push(resolve); });
                    throw new Error('aborted late rejection');
                }
                await new Promise<void>(resolve => { releases.push(resolve); });
                onChunk({
                    requestId: 9,
                    generation: req.generation,
                    utteranceId: req.utteranceId,
                    chunkIndex: 0,
                    isFinalChunk: true,
                    pcm: new Float32Array(100),
                    samplingRate: 24_000,
                    cue: {startChar: 0, endChar: 1, startTime: 0, endTime: 0.1},
                });
                return {voice: 'af_maple', chunks: 1};
            },
            emitEvent: () => undefined,
        });
        // 无 context 时 pause/resume 均不依赖 AudioContext。
        const p1 = slowPlayer.enqueue({type: 'READ_ALONG_ENQUEUE', sessionId: 'race', generation: 1, utteranceId: 'u1', text: 'a', language: 'en'});
        expect(await slowPlayer.control({type: 'READ_ALONG_CONTROL', sessionId: 'race', action: 'pause', generation: 1})).toBe(true);
        expect(await slowPlayer.control({type: 'READ_ALONG_CONTROL', sessionId: 'race', action: 'resume', generation: 1})).toBe(true);
        const p2 = slowPlayer.enqueue({type: 'READ_ALONG_ENQUEUE', sessionId: 'race', generation: 1, utteranceId: 'u2', text: 'b', language: 'en'});
        const p3 = await slowPlayer.enqueue({type: 'READ_ALONG_ENQUEUE', sessionId: 'race', generation: 1, utteranceId: 'u3', text: 'c', language: 'en'});
        expect(p3.accepted).toBe(false);
        await slowPlayer.control({type: 'READ_ALONG_CONTROL', sessionId: 'race', action: 'stop', generation: 1});
        for (const fn of releases.splice(0)) fn();
        expect((await p1).accepted).toBe(false);
        expect((await p2).accepted).toBe(false);

        // 在途失败若已被 stop 中止，不发错误事件。
        const pAbort = slowPlayer.enqueue({type: 'READ_ALONG_ENQUEUE', sessionId: 'race', generation: 2, utteranceId: 'abort-reject', text: 'd', language: 'en'});
        await slowPlayer.control({type: 'READ_ALONG_CONTROL', sessionId: 'race', action: 'stop', generation: 2});
        for (const fn of releases.splice(0)) fn();
        expect((await pAbort).accepted).toBe(false);

        // suspended ctx resume 拒绝吞并 + 已挂起时 pause 与已运行时 resume + close 拒绝吞并。
        await failingCtx.suspend();
        const pResumeFail = slowPlayer.enqueue({type: 'READ_ALONG_ENQUEUE', sessionId: 'race', generation: 3, utteranceId: 'u4', text: 'e', language: 'en'});
        for (const fn of releases.splice(0)) fn();
        await pResumeFail;
        expect(await slowPlayer.control({type: 'READ_ALONG_CONTROL', sessionId: 'race', action: 'pause', generation: 3})).toBe(true);
        failingCtx.setState('running');
        expect(await slowPlayer.control({type: 'READ_ALONG_CONTROL', sessionId: 'race', action: 'resume', generation: 3})).toBe(true);
        slowPlayer.dispose();

        // 从未创建 AudioContext 的播放器 dispose 走 ctx === null 分支。
        const idlePlayer = createReadAlongStreamPlayer({
            createAudioContext: () => createFakeAudioContext(),
            synthesizeStream: async () => ({voice: 'af_maple', chunks: 0}),
            emitEvent: () => undefined,
        });
        await idlePlayer.enqueue({
            type: 'READ_ALONG_ENQUEUE',
            sessionId: 'idle',
            generation: 1,
            utteranceId: 'empty',
            text: 'Empty',
            language: 'en-US',
        });
        expect(await idlePlayer.control({type: 'READ_ALONG_CONTROL', sessionId: 'idle', action: 'set-rate', rate: 1.25})).toBe(true);
        idlePlayer.dispose();

        // 停止与释放（先将 ctx 置为 closed 覆盖 dispose 时跳过 close 分支）。
        expect(await player.control({type: 'READ_ALONG_CONTROL', sessionId: 's1', action: 'stop', generation: 9})).toBe(true);
        expect(await player.control({type: 'READ_ALONG_CONTROL', sessionId: 'unknown', action: 'stop'})).toBe(false);
        ctx.setState('closed');
        player.dispose();
        player.dispose(); // 幂等
        expect((await player.enqueue({
            type: 'READ_ALONG_ENQUEUE',
            sessionId: 's1',
            generation: 10,
            utteranceId: 'u',
            text: 'After dispose',
            language: 'en-US',
        })).accepted).toBe(false);
    });

    it('stops progress timer when scheduled queue drains mid-synthesis and emits deferred ended without hanging or crashing', async () => {
        vi.useFakeTimers();
        const ctx = createFakeAudioContext();
        const events: ReadAlongPortEvent[] = [];
        let releaseU1!: () => void;
        let releaseU2!: () => void;
        let failU2 = false;
        const player = createReadAlongStreamPlayer({
            createAudioContext: () => ctx,
            synthesizeStream: async (req, onChunk) => {
                if (req.utteranceId === 'u1') {
                    onChunk({
                        requestId: 1,
                        generation: req.generation,
                        utteranceId: 'u1',
                        chunkIndex: 0,
                        isFinalChunk: true,
                        pcm: new Float32Array(2_400),
                        samplingRate: 24_000,
                        cue: {startChar: 0, endChar: 5, startTime: 0, endTime: 0.1},
                        backend: 'wasm',
                    });
                    await new Promise<void>(resolve => { releaseU1 = resolve; });
                    return {voice: 'af_maple', backend: 'wasm', chunks: 1};
                }
                await new Promise<void>(resolve => { releaseU2 = resolve; });
                if (failU2) throw new Error('synthesis failed');
                return {voice: 'af_maple', backend: 'wasm', chunks: 0};
            },
            emitEvent: (event) => events.push(event),
            progressIntervalMs: 50,
        });

        // Case 1: u1 audio finishes BEFORE u1 synthesizeStream resolves -> timer stops (no TypeError), then deferred ended fires in finally.
        const p1 = player.enqueue({type: 'READ_ALONG_ENQUEUE', sessionId: 'defer', generation: 1, utteranceId: 'u1', text: 'Hello', language: 'en-US'});
        expect(ctx.sources).toHaveLength(1);
        ctx.sources[0]!.onended?.();
        // Advancing timers while queue is empty and synthesis still pending must NOT throw TypeError in publishProgress.
        expect(() => vi.advanceTimersByTime(250)).not.toThrow();
        expect(events.filter(e => e.type === 'READ_ALONG_STATE' && e.phase === 'ended')).toHaveLength(0);
        releaseU1();
        await p1;
        expect(events.filter(e => e.type === 'READ_ALONG_STATE' && e.phase === 'ended')).toEqual([
            expect.objectContaining({phase: 'ended', activeUtteranceId: 'u1', generation: 1}),
        ]);

        // Case 2: u1 audio finishes while u2 is synthesizing and u2 subsequently errors -> error is NOT overwritten by stale ended.
        events.length = 0;
        failU2 = true;
        const p1b = player.enqueue({type: 'READ_ALONG_ENQUEUE', sessionId: 'defer', generation: 2, utteranceId: 'u1', text: 'Hello', language: 'en-US'});
        const p2b = player.enqueue({type: 'READ_ALONG_ENQUEUE', sessionId: 'defer', generation: 2, utteranceId: 'u2', text: 'World', language: 'en-US'});
        releaseU1();
        await p1b;
        ctx.sources.at(-1)!.onended?.();
        expect(() => vi.advanceTimersByTime(150)).not.toThrow();
        releaseU2();
        await p2b;
        const phases = events.filter((e): e is Extract<ReadAlongPortEvent, {type: 'READ_ALONG_STATE'}> => e.type === 'READ_ALONG_STATE').map(e => e.phase);
        expect(phases).toContain('error');
        expect(phases).not.toContain('ended');

        player.dispose();
        vi.useRealTimers();
    });

    it('covers SelectionTtsPlayer pause, resume (including interrupted play), and setRate controls', async () => {
        vi.useFakeTimers();
        let resolveResumePlay: (() => void) | undefined;
        let deferPlay = false;
        let audioPaused = false;
        const audio: SelectionAudioPort = {
            currentTime: 0,
            duration: 4,
            get paused() { return audioPaused; },
            playbackRate: 1,
            preload: '',
            src: '',
            onended: null,
            onerror: null,
            pause: vi.fn(() => { audioPaused = true; }),
            load: vi.fn(),
            play: vi.fn(async () => {
                if (deferPlay) {
                    await new Promise<void>(resolve => { resolveResumePlay = resolve; });
                } else {
                    audioPaused = false;
                }
            }),
            removeAttribute: vi.fn(),
        };
        const selectionPlayer = createSelectionTtsPlayer({
            createAudio: () => audio,
            decodeBase64: () => new Uint8Array([1]),
            createObjectUrl: () => 'blob:1',
            revokeObjectUrl: vi.fn(),
            notify: vi.fn(),
            notifyProgress: vi.fn(),
        });
        const r = {tabId: 1, clientRequestId: 'sel-1'};
        expect(selectionPlayer.pause(r)).toBe(false);
        expect(await selectionPlayer.resume(r)).toBe(false);
        expect(selectionPlayer.setRate({...r, rate: 1.5})).toBe(false);
        expect(() => selectionPlayer.setRate({...r, rate: 0})).toThrow('TTS rate 无效');
        expect(() => selectionPlayer.setRate({...r, rate: 5})).toThrow('TTS rate 无效');
        expect(() => selectionPlayer.setRate({...r, rate: Number.NaN})).toThrow('TTS rate 无效');

        await selectionPlayer.play({sourceUrl: 'https://audio.test/a.mp3', text: 'Hello world', rate: 1.25, ...r});
        expect(audio.playbackRate).toBe(1.25);
        expect(selectionPlayer.setRate({...r, rate: 1.5})).toBe(true);
        expect(audio.playbackRate).toBe(1.5);
        expect(selectionPlayer.pause(r)).toBe(true);
        expect(await selectionPlayer.resume(r)).toBe(true);

        // resume 期间被 pause / stop 打断时返回 false；play 期间被 pause 时不启动进度定时器。
        deferPlay = true;
        const interrupted = selectionPlayer.resume(r);
        selectionPlayer.pause(r);
        resolveResumePlay?.();
        expect(await interrupted).toBe(false);

        const stoppedResume = selectionPlayer.resume(r);
        selectionPlayer.stop(r);
        resolveResumePlay?.();
        expect(await stoppedResume).toBe(false);

        const pausedPlay = selectionPlayer.play({sourceUrl: 'https://audio.test/b.mp3', text: 'Hi', ...r});
        selectionPlayer.pause(r);
        resolveResumePlay?.();
        await pausedPlay;
        selectionPlayer.dispose();
    });

    it('[P3-02] updates playbackRate in place for any already-started chunk (index > 0), not only index 0', async () => {
        vi.useFakeTimers();
        const ctx = createFakeAudioContext();
        const player = createReadAlongStreamPlayer({
            createAudioContext: () => ctx,
            synthesizeStream: async (req, onChunk) => {
                for (let idx = 0; idx < 2; idx += 1) {
                    onChunk({
                        requestId: 1,
                        generation: req.generation,
                        utteranceId: req.utteranceId,
                        chunkIndex: idx,
                        isFinalChunk: idx === 1,
                        pcm: new Float32Array(12_000).fill(0.2),
                        samplingRate: 24_000,
                        cue: {startChar: idx * 5, endChar: (idx + 1) * 5, startTime: idx * 0.5, endTime: (idx + 1) * 0.5},
                        backend: 'wasm',
                    });
                }
                return {voice: 'af_maple', backend: 'wasm', chunks: 2};
            },
            emitEvent: () => undefined,
        });

        await player.enqueue({
            type: 'READ_ALONG_ENQUEUE',
            sessionId: 'rate-in-place',
            generation: 1,
            utteranceId: 'u1',
            text: 'HelloWorld',
            language: 'en-US',
            speed: 1,
        });
        expect(ctx.sources).toHaveLength(2);
        // 模拟 audio thread 已进入第 2 块（index 1），但第 1 块的 onended 尚未派发
        const chunk1Start = ctx.sources[1]!.startedAt!;
        ctx.setTime(chunk1Start + 0.1);
        const beforeCount = ctx.sources.length;
        expect(await player.control({
            type: 'READ_ALONG_CONTROL',
            sessionId: 'rate-in-place',
            action: 'set-rate',
            generation: 1,
            rate: 1.5,
        })).toBe(true);
        // 两块都已在播放时间线上，均就地调速，不重建新 AudioBufferSourceNode
        expect(ctx.sources).toHaveLength(beforeCount);
        expect(ctx.sources[0]!.playbackRate.value).toBe(1.5);
        expect(ctx.sources[1]!.playbackRate.value).toBe(1.5);
        expect(ctx.sources[1]!.stopped).toBe(false);
        player.dispose();
        vi.useRealTimers();
    });

    it('routes READ_ALONG_ENQUEUE and READ_ALONG_CONTROL in ttsRoutes and relays via background port', async () => {
        const readAlongPlayer = {
            enqueue: vi.fn(async () => ({accepted: true, bufferedBytes: 64})),
            control: vi.fn(async () => true),
        };
        const routes = createTtsRoutes({
            runtimeId: 'ext-1',
            translate: async () => '',
            ttsPlayer: {play: async () => undefined, stop: () => false, seek: () => false},
            fetchImage: async () => null,
            translateImage: async () => null,
            translateArea: async () => null,
            downloadOcrLanguages: async () => undefined,
            readAlongPlayer,
        });

        const sendResponse = vi.fn();
        routes.READ_ALONG_ENQUEUE!(
            {sessionId: 's1', generation: 1, utteranceId: '0:0:source', text: 'Hello', language: 'en'},
            {id: 'ext-1'},
            sendResponse,
        );
        await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledWith({success: true, accepted: true, bufferedBytes: 64}));

        sendResponse.mockReset();
        routes.READ_ALONG_CONTROL!({sessionId: 's1', action: 'pause'}, {id: 'ext-1'}, sendResponse);
        await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledWith({success: true, applied: true}));

        // 未启用 readAlongPlayer 时诚实报错。
        const disabledRoutes = createTtsRoutes({
            runtimeId: 'ext-1',
            translate: async () => '',
            ttsPlayer: {play: async () => undefined, stop: () => false, seek: () => false},
            fetchImage: async () => null,
            translateImage: async () => null,
            translateArea: async () => null,
            downloadOcrLanguages: async () => undefined,
        });
        sendResponse.mockReset();
        disabledRoutes.READ_ALONG_ENQUEUE!({}, {id: 'ext-1'}, sendResponse);
        expect(sendResponse).toHaveBeenCalledWith({success: false, error: '流式听读播放器未启用'});
        sendResponse.mockReset();
        disabledRoutes.READ_ALONG_CONTROL!({}, {id: 'ext-1'}, sendResponse);
        expect(sendResponse).toHaveBeenCalledWith({success: false, error: '流式听读播放器未启用'});

        // Background port relay 端到端转发、错误回传与断开清理。
        let connectCb: ((port: RelayPortLike) => void) | undefined;
        let runtimeMsgCb: ((msg: unknown) => void) | undefined;
        const send = vi.fn(async (msg: {type: string; utteranceId?: string}) => {
            if (msg.utteranceId === 'err-resp') return {success: false, error: 'offscreen failed', errorCode: 'local-tts-model-not-downloaded'};
            if (msg.utteranceId === 'err-resp-plain') return {success: false, error: ''};
            if (msg.utteranceId === 'throw-resp') throw new Error('boom');
            if (msg.utteranceId === 'throw-str') throw 'raw-boom';
            if (msg.type === 'READ_ALONG_ENQUEUE') return {success: true, accepted: true, bufferedBytes: 128};
            if (msg.type === 'READ_ALONG_CONTROL' && (msg as {action?: string}).action === 'resume') throw new Error('ctrl err');
            return {success: true, applied: true};
        });
        const sendIfPresent = vi.fn(async () => { throw new Error('offscreen closed'); });
        const client: OffscreenClient = {
            hasDocument: async () => true,
            ensureDocument: async () => undefined,
            getDocumentEpoch: () => 0,
            send: send as OffscreenClient['send'],
            sendIfPresent: sendIfPresent as OffscreenClient['sendIfPresent'],
        };
        const relay = createReadAlongPortRelay({
            client,
            onConnect: {addListener: fn => { connectCb = fn; }, removeListener: vi.fn()},
            onRuntimeMessage: {addListener: fn => { runtimeMsgCb = fn; }, removeListener: vi.fn()},
        });

        // 忽略非 read-along 端口。
        connectCb!({name: 'other-port', postMessage: vi.fn(), onMessage: {addListener: vi.fn(), removeListener: vi.fn()}, onDisconnect: {addListener: vi.fn(), removeListener: vi.fn()}});

        let portMsgCb: ((msg: unknown) => void) | undefined;
        let portDisconnectCb: (() => void) | undefined;
        const postedToUi: ReadAlongPortEvent[] = [];
        let throwOnPost = false;
        const uiPort: RelayPortLike = {
            name: READ_ALONG_PORT_NAME,
            postMessage: (e) => {
                if (throwOnPost) throw new Error('port closed');
                postedToUi.push(e);
            },
            onMessage: {addListener: fn => { portMsgCb = fn; }, removeListener: vi.fn()},
            onDisconnect: {addListener: fn => { portDisconnectCb = fn; }, removeListener: vi.fn()},
        };
        connectCb!(uiPort);

        // 非法消息忽略。
        portMsgCb!({invalid: true});
        // 正常入队、失败回包与异常回包。
        portMsgCb!({type: 'READ_ALONG_ENQUEUE', sessionId: 's1', generation: 1, utteranceId: 'ok', text: 'Hi', language: 'en'});
        portMsgCb!({type: 'READ_ALONG_ENQUEUE', sessionId: 's1', generation: 1, utteranceId: 'err-resp', text: 'Hi', language: 'en'});
        portMsgCb!({type: 'READ_ALONG_ENQUEUE', sessionId: 's1', generation: 1, utteranceId: 'err-resp-plain', text: 'Hi', language: 'en'});
        portMsgCb!({type: 'READ_ALONG_ENQUEUE', sessionId: 's1', generation: 1, utteranceId: 'throw-resp', text: 'Hi', language: 'en'});
        portMsgCb!({type: 'READ_ALONG_ENQUEUE', sessionId: 's1', generation: 1, utteranceId: 'throw-str', text: 'Hi', language: 'en'});
        portMsgCb!({type: 'READ_ALONG_CONTROL', sessionId: 's2', action: 'pause'});
        portMsgCb!({type: 'READ_ALONG_CONTROL', sessionId: 's2', action: 'resume'});
        await vi.waitFor(() => expect(postedToUi.length).toBeGreaterThanOrEqual(4));
        expect(postedToUi.some(e => e.type === 'READ_ALONG_STATE' && e.errorCode === 'local-tts-model-not-downloaded')).toBe(true);
        expect(postedToUi.some(e => e.type === 'READ_ALONG_STATE' && e.error === 'boom')).toBe(true);
        expect(postedToUi.some(e => e.type === 'READ_ALONG_STATE' && e.error === 'raw-boom')).toBe(true);

        // Offscreen 进度广播按 sessionId 精准投递，未知 session 忽略，postMessage 抛错自动清理映射。
        runtimeMsgCb!({type: 'UNKNOWN'});
        runtimeMsgCb!({
            type: 'READ_ALONG_PROGRESS',
            sessionId: 'unregistered',
            generation: 1,
            utteranceId: 'ok',
            progress: {start: 0, end: 2, fraction: 0.5, estimated: true},
            currentTime: 0.2,
            duration: 0.4,
        });
        runtimeMsgCb!({
            type: 'READ_ALONG_PROGRESS',
            sessionId: 's2',
            generation: 1,
            utteranceId: 'ok',
            progress: {start: 0, end: 2, fraction: 0.5, estimated: true},
            currentTime: 0.2,
            duration: 0.4,
        });
        expect(postedToUi.some(e => e.type === 'READ_ALONG_PROGRESS' && e.sessionId === 's2')).toBe(true);

        throwOnPost = true;
        runtimeMsgCb!({
            type: 'READ_ALONG_PROGRESS',
            sessionId: 's2',
            generation: 1,
            utteranceId: 'ok',
            progress: {start: 0, end: 2, fraction: 0.6, estimated: true},
            currentTime: 0.3,
            duration: 0.4,
        });
        expect(sendIfPresent).toHaveBeenCalledWith({type: 'READ_ALONG_CONTROL', sessionId: 's2', action: 'stop'});
        // 端口重新注册 s3 并测试 throw-resp 时 port.postMessage 抛错吞并，然后断开触发 sendIfPresent 拒绝吞并。
        portMsgCb!({type: 'READ_ALONG_ENQUEUE', sessionId: 's3', generation: 1, utteranceId: 'throw-resp', text: 'Hi', language: 'en'});
        await Promise.resolve();
        await Promise.resolve();
        portDisconnectCb!();
        expect(sendIfPresent).toHaveBeenCalledWith({type: 'READ_ALONG_CONTROL', sessionId: 's3', action: 'stop'});

        // allowedSenderOrigin 拒绝非同源端口连接。
        let guardedConnect: ((port: RelayPortLike) => void) | undefined;
        const guardedRelay = createReadAlongPortRelay({
            client,
            allowedSenderOrigin: 'chrome-extension://owner/',
            onConnect: {addListener: fn => { guardedConnect = fn; }, removeListener: vi.fn()},
            onRuntimeMessage: {addListener: vi.fn(), removeListener: vi.fn()},
        });
        const evilAddListener = vi.fn();
        guardedConnect!({
            name: READ_ALONG_PORT_NAME,
            sender: {url: 'https://evil.example/page'},
            postMessage: vi.fn(),
            onMessage: {addListener: evilAddListener, removeListener: vi.fn()},
            onDisconnect: {addListener: vi.fn(), removeListener: vi.fn()},
        });
        expect(evilAddListener).not.toHaveBeenCalled();
        // 缺失 sender.url 时同样 fail-closed 拒绝连接。
        guardedConnect!({
            name: READ_ALONG_PORT_NAME,
            postMessage: vi.fn(),
            onMessage: {addListener: evilAddListener, removeListener: vi.fn()},
            onDisconnect: {addListener: vi.fn(), removeListener: vi.fn()},
        });
        expect(evilAddListener).not.toHaveBeenCalled();
        guardedRelay.dispose();

        // 未绑定 sessionId 的端口断开时不发送 stop。
        let freshDisconnect: (() => void) | undefined;
        connectCb!({
            name: READ_ALONG_PORT_NAME,
            postMessage: vi.fn(),
            onMessage: {addListener: vi.fn(), removeListener: vi.fn()},
            onDisconnect: {addListener: fn => { freshDisconnect = fn; }, removeListener: vi.fn()},
        });
        freshDisconnect!();

        // 第二个活跃端口由 dispose() 统一清理，dispose 后忽略后续事件。
        const activePort: RelayPortLike = {
            name: READ_ALONG_PORT_NAME,
            postMessage: vi.fn(),
            onMessage: {addListener: fn => { portMsgCb = fn; }, removeListener: vi.fn()},
            onDisconnect: {addListener: vi.fn(), removeListener: vi.fn()},
        };
        connectCb!(activePort);
        relay.dispose();
        relay.dispose();
        connectCb!(activePort);
        runtimeMsgCb!({type: 'READ_ALONG_STATE', sessionId: 's3', generation: 1, phase: 'idle'});
        portMsgCb!({type: 'READ_ALONG_CONTROL', sessionId: 's3', action: 'stop'});
    });

    it('registers read-along port relay inside createSelectionTtsRuntimeHandlers when extension playback & runtime events exist', async () => {
        vi.resetModules();
        const addConnect = vi.fn();
        const removeConnect = vi.fn();
        const addMsg = vi.fn();
        const removeMsg = vi.fn();
        vi.doMock('webextension-polyfill', () => ({
            default: {
                runtime: {
                    id: 'test-ext',
                    getURL: (p: string) => `chrome-extension://test-ext/${p}`,
                    onConnect: {addListener: addConnect, removeListener: removeConnect},
                    onMessage: {addListener: addMsg, removeListener: removeMsg},
                },
            },
        }));
        const {createSelectionTtsRuntimeHandlers} = await import('@/src/app/background/selectionTtsRuntime');
        const handlers = createSelectionTtsRuntimeHandlers({
            browser: 'chrome',
            manifestVersion: 3,
            selectionTtsExtensionPlayback: true,
        } as unknown as Parameters<typeof createSelectionTtsRuntimeHandlers>[0]);
        expect(handlers.length).toBeGreaterThan(0);
        expect(addConnect).toHaveBeenCalledTimes(1);
        expect(addMsg).toHaveBeenCalledTimes(1);
        vi.doUnmock('webextension-polyfill');
    });
});
