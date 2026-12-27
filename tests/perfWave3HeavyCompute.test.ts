/**
 * @file tests/perfWave3HeavyCompute.test.ts
 * 文件职责：验证 Wave 2B–3 重计算优化项的功能正确性、边界回退与 100% 4D V8 覆盖率。
 * 主要内容：覆盖 COOP/COEP 与词典 iframe credentialless、WebAssembly.Module 共享预编译缓存、OPUS 长度分组批量推理与高吞吐 WASM 线程、Local TTS Chunk-1 渐进流式播放与路由、PDF 4-Worker 池与子线程入口、OCR 异步 ImageBitmap 预处理与 Manga Worker 补丁回写、local-media 同源 BroadcastChannel 二进制直传、以及 Kuromoji 解压 `.dat` IndexedDB 持久缓存。
 * 模块边界：纯隔离单元测试，不访问外部网络、不启动真实浏览器或真实 AI 权重下载。
 */
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createChromiumManifest} from '../scripts/testing/wxt-manifest-helpers';
import {
    clearSharedWasmModuleCache,
    compileSharedWasmModule,
} from '@/src/shared/onnx/resources';
import {
    createPdfComputeWorkerPool,
    handlePdfComputeWorkerRequest,
    PDF_PARSE_PREFETCH_WINDOW,
    resolvePdfLayoutWorkerCount,
    type PdfComputeWorkerRequest,
    type PdfComputeWorkerResponse,
    type PdfWorkerPort,
} from '@/src/features/document-translation/services/pdfLayoutWorkerPool';
import {startPdfLayoutWorker} from '@/src/features/document-translation/services/pdfLayout.worker';
import {preparePreprocessedOcrInputAsync} from '@/src/features/image-translation/ocr/ocrPreprocess';
import {createMangaInferenceClient} from '@/src/features/image-translation/runtime/offscreen/mangaInferenceClient';
import {ProgressiveLocalTtsPlayer} from '@/src/app/offscreen/ttsPlayback';
import {createTtsRoutes} from '@/src/app/offscreen/routes/ttsRoutes';
import {OFFSCREEN_CANCEL_LOCAL_TTS_MESSAGE_TYPE} from '@/src/platform/offscreen/client';
import {VIDEO_LOCAL_TRANSCRIPTION_STATE_MESSAGE} from '@/src/features/video-subtitle/transcription';
import {
    convertPcm16ToWhisperFloat32,
    disposeLocalMediaBinaryChannel,
    installLocalMediaBinaryChannel,
    transcribeLocalVideoAudio,
} from '@/src/features/video-subtitle/offscreen/transcription';
import {
    createDirectBinaryTranscriptionTransport,
    encodePcmFloat32ToInt16,
    LocalMediaTranscriptionSession,
} from '@/src/features/video-subtitle/local-media/transcriptionService';
import {
    createCachedJapaneseBuilder,
    createIdbDecompressedDictionaryCache,
} from '@/src/features/video-subtitle/reading/cachedJapaneseTokenizer';
import {createMangaPatch} from '@/src/features/image-translation/inpainting/mangaInpainting';

// Minimal valid WebAssembly module: \0asm\1\0\0\0
const MINIMAL_WASM_BYTES = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

beforeEach(() => {
    clearSharedWasmModuleCache();
    disposeLocalMediaBinaryChannel();
});

afterEach(() => {
    clearSharedWasmModuleCache();
    disposeLocalMediaBinaryChannel();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('Wave 2B-3 Heavy Compute: COOP/COEP & Shared WebAssembly.Module', () => {
    it('enables COOP same-origin + COEP credentialless only for Chrome/Edge MV3', () => {
        expect(createChromiumManifest({browser: 'chrome'})).toEqual({
            minimum_chrome_version: '137',
            cross_origin_opener_policy: {value: 'same-origin'},
            cross_origin_embedder_policy: {value: 'credentialless'},
        });
        expect(createChromiumManifest({browser: 'edge'})).toEqual({
            minimum_chrome_version: '137',
            cross_origin_opener_policy: {value: 'same-origin'},
            cross_origin_embedder_policy: {value: 'credentialless'},
        });
        expect(createChromiumManifest({browser: 'firefox'})).toEqual({});
        expect(createChromiumManifest({browser: 'safari'})).toEqual({});
    });

    it('deduplicates compiled WebAssembly.Module by URL, supports streaming/fallback compile, and evicts failures', async () => {
        // Custom byte loader + dedup
        let loadCount = 0;
        const loader = async () => {
            loadCount += 1;
            return MINIMAL_WASM_BYTES;
        };
        const [m1, m2] = await Promise.all([
            compileSharedWasmModule('chrome-extension://test/ort.wasm', loader),
            compileSharedWasmModule('chrome-extension://test/ort.wasm', loader),
        ]);
        expect(m1).toBeInstanceOf(WebAssembly.Module);
        expect(m2).toBe(m1);
        expect(loadCount).toBe(1);

        // Streaming compile path + fallback when compileStreaming rejects
        const fakeModule = m1;
        const compileStreaming = vi.fn()
            .mockResolvedValueOnce(fakeModule)
            .mockRejectedValueOnce(new TypeError('bad mime'));
        vi.stubGlobal('WebAssembly', {
            Module: WebAssembly.Module,
            compile: WebAssembly.compile.bind(WebAssembly),
            compileStreaming,
        });
        const fetchMock = vi.fn(async () => ({
            arrayBuffer: async () => MINIMAL_WASM_BYTES.buffer.slice(0),
        }));
        vi.stubGlobal('fetch', fetchMock);

        const streamed = await compileSharedWasmModule('https://example.invalid/stream.wasm');
        expect(streamed).toBe(fakeModule);
        const fallback = await compileSharedWasmModule('https://example.invalid/fallback.wasm');
        expect(fallback).toBeInstanceOf(WebAssembly.Module);
        expect(compileStreaming).toHaveBeenCalledTimes(2);

        // Failure is evicted so subsequent retry succeeds
        let failOnce = true;
        await expect(compileSharedWasmModule('https://example.invalid/retry.wasm', async () => {
            if (failOnce) {
                failOnce = false;
                throw new Error('transient');
            }
            return MINIMAL_WASM_BYTES;
        })).rejects.toThrow('transient');
        const retried = await compileSharedWasmModule('https://example.invalid/retry.wasm', async () => MINIMAL_WASM_BYTES);
        expect(retried).toBeInstanceOf(WebAssembly.Module);
    });
});

describe('Wave 2B-3 Heavy Compute: OPUS Length-Grouped Batching & Local TTS Chunk-1 Streaming', () => {
    it('groups OPUS chunks by length (4-8) preserving original indices and resolves high-throughput WASM threads', async () => {
        const prevCoi = (globalThis as {crossOriginIsolated?: boolean}).crossOriginIsolated;
        const prevNav = globalThis.navigator;
        try {
            vi.stubGlobal('self', {
                addEventListener: vi.fn(),
                postMessage: vi.fn(),
                setTimeout,
                clearTimeout,
                location: {href: 'chrome-extension://test/localTranslationWorker.js'},
            });
            const mod = await import('@/src/features/local-translation/offscreen/translation.worker');
            expect(mod.groupOpusChunksByLength(['   ', '\n'])).toEqual([]);
            const chunks = ['long sentence number one here', 'hi', '   ', 'medium phrase', 'yo', 'a', 'b', 'c', 'd'];
            const groups = mod.groupOpusChunksByLength(chunks, 4);
            expect(groups).toHaveLength(2);
            expect(groups[0]!.texts).toEqual(['a', 'b', 'c', 'd']);
            expect(groups[1]!.texts).toEqual(['hi', 'yo', 'medium phrase', 'long sentence number one here']);
            expect(groups.flatMap(g => g.indices).sort((a, b) => a - b)).toEqual([0, 1, 3, 4, 5, 6, 7, 8]);

            Object.defineProperty(globalThis, 'crossOriginIsolated', {value: false, configurable: true});
            expect(mod.resolveTranslationWasmThreads()).toBe(1);
            Object.defineProperty(globalThis, 'crossOriginIsolated', {value: true, configurable: true});
            vi.stubGlobal('navigator', {hardwareConcurrency: 12, deviceMemory: 16});
            expect(mod.resolveTranslationWasmThreads()).toBe(6);
            vi.stubGlobal('navigator', {hardwareConcurrency: 4, deviceMemory: 4});
            expect(mod.resolveTranslationWasmThreads()).toBe(1);
            vi.stubGlobal('navigator', {hardwareConcurrency: 8, deviceMemory: 8});
            expect(mod.resolveTranslationWasmThreads()).toBe(4);
        } finally {
            Object.defineProperty(globalThis, 'crossOriginIsolated', {value: prevCoi, configurable: true});
            vi.stubGlobal('navigator', prevNav);
        }
    });

    it('plays Local TTS from Chunk 1 immediately via ProgressiveLocalTtsPlayer & LOCAL_TTS_PLAY_STREAM route', async () => {
        const states: string[] = [];
        const scheduledCues: number[] = [];
        const createdSources: Array<{
            buffer: unknown;
            playbackRate: {value: number};
            onended: (() => void) | null;
            connect: ReturnType<typeof vi.fn>;
            disconnect: ReturnType<typeof vi.fn>;
            start: ReturnType<typeof vi.fn>;
            stop: ReturnType<typeof vi.fn>;
        }> = [];
        const ctx = {
            currentTime: 0,
            state: 'suspended' as 'suspended' | 'running' | 'closed',
            destination: {},
            createBuffer: vi.fn((_ch: number, len: number, sr: number) => ({
                duration: len / sr,
                copyToChannel: vi.fn(),
            })),
            createBufferSource: vi.fn(() => {
                const src = {
                    buffer: null as unknown,
                    playbackRate: {value: 1},
                    onended: null as (() => void) | null,
                    connect: vi.fn(),
                    disconnect: vi.fn(),
                    start: vi.fn(),
                    stop: vi.fn(),
                };
                createdSources.push(src);
                return src;
            }),
            resume: vi.fn(async () => { ctx.state = 'running'; }),
            suspend: vi.fn(async () => { ctx.state = 'suspended'; }),
            close: vi.fn(async () => { ctx.state = 'closed'; }),
        };
        const player = new ProgressiveLocalTtsPlayer({
            createAudioContext: () => ctx as never,
            onState: (phase) => states.push(phase),
            onChunkScheduled: (_cue, idx) => scheduledCues.push(idx),
        });

        // Pause/resume before context exists return false
        expect(await player.pause()).toBe(false);
        expect(await player.resume()).toBe(false);
        expect(player.setRate(0.1)).toBe(false);
        expect(player.setRate(Number.NaN)).toBe(false);
        expect(player.stop()).toBe(false);

        player.startSession(1.25);
        player.enqueueChunk({
            pcm: new Float32Array([0.1, 0.2, 0.3, 0.4]),
            samplingRate: 24000,
            cue: {startChar: 0, endChar: 4, startTime: 0, endTime: 0.2},
            chunkIndex: 0,
        });
        expect(player.isPlaying()).toBe(true);
        expect(states).toEqual(['playing']);
        expect(scheduledCues).toEqual([0]);
        expect(player.getTimings()).toHaveLength(1);
        expect(createdSources[0]!.playbackRate.value).toBe(1.25);

        // Rate change updates active sources live
        expect(player.setRate(1.5)).toBe(true);
        expect(createdSources[0]!.playbackRate.value).toBe(1.5);

        // Pause & resume (both running/suspended and non-running/non-suspended branches)
        ctx.state = 'suspended';
        expect(await player.pause()).toBe(true);
        ctx.state = 'running';
        expect(await player.resume()).toBe(true);
        ctx.state = 'running';
        expect(await player.pause()).toBe(true);
        expect(player.isPlaying()).toBe(false);
        expect(await player.pause()).toBe(false);
        expect(await player.resume()).toBe(true);
        expect(await player.resume()).toBe(false);

        // Enqueue chunk 1, finish, and drain both onended callbacks (also cover ctx.resume rejection catch)
        ctx.state = 'suspended';
        ctx.resume.mockRejectedValueOnce(new Error('autoplay blocked'));
        player.enqueueChunk({
            pcm: new Float32Array([0.5, 0.6]),
            samplingRate: 24000,
            cue: {startChar: 4, endChar: 8, startTime: 0.2, endTime: 0.4},
            chunkIndex: 1,
        });
        player.finish();
        createdSources[0]!.disconnect.mockImplementationOnce(() => { throw new Error('already disconnected'); });
        createdSources[0]!.onended!();
        createdSources[1]!.onended!();
        expect(states.at(-1)).toBe('ended');
        expect(player.isPlaying()).toBe(false);

        // Finish when already empty emits ended immediately
        player.startSession(1);
        player.enqueueChunk({
            pcm: new Float32Array([0.2]),
            samplingRate: 24000,
            cue: {startChar: 0, endChar: 1, startTime: 0, endTime: 0.1},
            chunkIndex: 0,
        });
        createdSources.at(-1)!.onended!();
        player.finish();
        expect(states.at(-1)).toBe('ended');

        // Stop while active notifies stopped and ignores stop/disconnect errors
        player.startSession(1);
        player.enqueueChunk({
            pcm: new Float32Array([0.2]),
            samplingRate: 24000,
            cue: {startChar: 0, endChar: 1, startTime: 0, endTime: 0.1},
            chunkIndex: 0,
        });
        createdSources.at(-1)!.stop.mockImplementationOnce(() => { throw new Error('stop err'); });
        createdSources.at(-1)!.disconnect.mockImplementationOnce(() => { throw new Error('disc err'); });
        expect(player.stop()).toBe(true);
        expect(states.at(-1)).toBe('stopped');

        // Dispose closes open AudioContext, swallows close rejection, skips already-closed, and is idempotent
        player.dispose();
        expect(ctx.close).toHaveBeenCalledOnce();
        player.dispose();
        expect(ctx.close).toHaveBeenCalledOnce();
        const closedCtx = {...ctx, state: 'closed', close: vi.fn(async () => undefined)};
        const closedPlayer = new ProgressiveLocalTtsPlayer({createAudioContext: () => closedCtx as never});
        closedPlayer.enqueueChunk({pcm: new Float32Array([0.1]), samplingRate: 24000, cue: {startChar: 0, endChar: 1, startTime: 0, endTime: 0.1}, chunkIndex: 0});
        closedPlayer.dispose();
        expect(closedCtx.close).not.toHaveBeenCalled();
        const failingCloseCtx = {...ctx, state: 'running', close: vi.fn(async () => { throw new Error('close err'); })};
        const failingClosePlayer = new ProgressiveLocalTtsPlayer({createAudioContext: () => failingCloseCtx as never});
        failingClosePlayer.enqueueChunk({pcm: new Float32Array([0.1]), samplingRate: 24000, cue: {startChar: 0, endChar: 1, startTime: 0, endTime: 0.1}, chunkIndex: 0});
        failingClosePlayer.dispose();
        expect(failingCloseCtx.close).toHaveBeenCalledOnce();

        // Route integration: LOCAL_TTS_PLAY_STREAM (disabled, validation, cancelled, success, error)
        const baseDeps = {
            translate: vi.fn(),
            ttsPlayer: {play: vi.fn(), stop: vi.fn(), seek: vi.fn()},
            fetchImage: vi.fn(),
            translateImage: vi.fn(),
            translateArea: vi.fn(),
            downloadOcrLanguages: vi.fn(),
        };
        const disabledRoutes = createTtsRoutes(baseDeps);
        const disabledResp = vi.fn();
        disabledRoutes.LOCAL_TTS_PLAY_STREAM({requestId: 'r0', text: 'hi', language: 'en', voice: 'zf_001'}, {}, disabledResp);
        expect(disabledResp).toHaveBeenCalledWith({success: false, error: '本地流式 TTS 播放未启用'});

        const synthesizeStream = vi.fn(async (req, onChunk) => {
            expect(req.immediateFirstChunk).toBe(true);
            onChunk({
                requestId: 1,
                generation: 1,
                utteranceId: req.utteranceId,
                chunkIndex: 0,
                isFinalChunk: false,
                pcm: new Float32Array([0.1, 0.2]),
                samplingRate: 24000,
                cue: {startChar: 0, endChar: 2, startTime: 0, endTime: 0.1},
            });
            return {voice: 'zf_001', backend: 'webgpu' as const, chunks: 1};
        });
        const routes = createTtsRoutes({
            ...baseDeps,
            progressiveTtsPlayer: player,
            localTts: {
                synthesize: vi.fn(),
                synthesizeStream,
                prepare: vi.fn(),
                status: vi.fn(),
                removeModel: vi.fn(),
            },
        });
        const badResp = vi.fn();
        routes.LOCAL_TTS_PLAY_STREAM({requestId: '', text: 'hi', language: 'en', voice: 'zf_001'}, {}, badResp);
        expect(badResp.mock.calls[0]![0]).toMatchObject({success: false});

        // Pre-cancelled requestId returns cancelled immediately
        routes[OFFSCREEN_CANCEL_LOCAL_TTS_MESSAGE_TYPE]({requestId: 'pre-cancel'}, {}, vi.fn());
        const preCancelResp = vi.fn();
        routes.LOCAL_TTS_PLAY_STREAM({requestId: 'pre-cancel', text: 'hi', language: 'en', voice: 'zf_001'}, {}, preCancelResp);
        expect(preCancelResp).toHaveBeenCalledWith({success: false, cancelled: true, requestId: 'pre-cancel', error: '本地 TTS 请求已取消'});

        const okResp = await new Promise<unknown>((resolve) => {
            routes.LOCAL_TTS_PLAY_STREAM({requestId: 'stream-1', text: 'Hello world', language: 'en', voice: 'zf_001', speed: 1.1, rate: 1.2}, {}, resolve);
        });
        expect(okResp).toMatchObject({success: true, requestId: 'stream-1', voice: 'zf_001', chunks: 1});

        // Concurrent duplicate requestId rejected & synthesis error stops player
        synthesizeStream.mockImplementationOnce(() => new Promise((_res, rej) => {
            setTimeout(() => rej(new Error('stream boom')), 10);
        }));
        const errPromise = new Promise<unknown>((resolve) => {
            routes.LOCAL_TTS_PLAY_STREAM({requestId: 'stream-dup', text: 'Hello', language: 'en', voice: 'zf_001'}, {}, resolve);
        });
        const dupResp = vi.fn();
        routes.LOCAL_TTS_PLAY_STREAM({requestId: 'stream-dup', text: 'Hello', language: 'en', voice: 'zf_001'}, {}, dupResp);
        expect(dupResp.mock.calls[0]![0]).toMatchObject({success: false, error: 'Offscreen 本地 TTS requestId 正在执行'});
        expect(await errPromise).toMatchObject({success: false, requestId: 'stream-dup', error: 'stream boom'});

        // Cover immediateFirstChunk forwarding inside synthesizeLocalTtsStream (src/features/local-tts/offscreen/tts.ts:454)
        vi.resetModules();
        const postedToWorker: unknown[] = [];
        class FakeTtsWorker {
            onmessage: ((event: MessageEvent) => void) | null = null;
            onerror: ((event: ErrorEvent) => void) | null = null;
            postMessage(msg: {requestId: number}) {
                postedToWorker.push(msg);
                queueMicrotask(() => {
                    this.onmessage?.({
                        data: {
                            requestId: msg.requestId,
                            success: true,
                            kind: 'chunk',
                            generation: 1,
                            utteranceId: 'u-imm',
                            chunkIndex: 0,
                            isFinalChunk: true,
                            pcm: new Float32Array([0.1, 0.2]),
                            samplingRate: 24000,
                            cue: {startChar: 0, endChar: 2, startTime: 0, endTime: 0.1},
                            backend: 'wasm',
                        },
                    } as unknown as MessageEvent);
                    this.onmessage?.({
                        data: {
                            requestId: msg.requestId,
                            success: true,
                            kind: 'done',
                            generation: 1,
                            utteranceId: 'u-imm',
                            backend: 'wasm',
                        },
                    } as unknown as MessageEvent);
                });
            }
            terminate = vi.fn();
        }
        vi.stubGlobal('Worker', FakeTtsWorker);
        vi.stubGlobal('window', {location: {href: 'chrome-extension://test/offscreen.html'}, setTimeout, clearTimeout});
        vi.stubGlobal('caches', {
            open: async () => ({
                match: async () => ({ok: true, headers: new Headers(), clone: () => ({ok: true})}),
                keys: async () => [],
            }),
        });
        const ttsMod = await import('@/src/features/local-tts/offscreen/tts');
        const received: number[] = [];
        const streamRes = await ttsMod.synthesizeLocalTtsStream(
            {text: '你好', language: 'zh', preferredVoice: 'zf_001', speed: 1, generation: 1, utteranceId: 'u-imm', immediateFirstChunk: true},
            (pkt) => received.push(pkt.chunkIndex),
        );
        expect(streamRes.chunks).toBe(1);
        expect(received).toEqual([0]);
        expect(postedToWorker[0]).toMatchObject({type: 'synthesize-stream', immediateFirstChunk: true});
        ttsMod.disposeLocalTtsWorker();
    });
});

describe('Wave 2B-3 Heavy Compute: PDF 4-Worker Pool & Worker Entry', () => {
    it('scales worker count up to 4, dispatches layout/strip over workers, handles errors/aborts/fallback, and runs worker entry', async () => {
        expect(PDF_PARSE_PREFETCH_WINDOW).toBe(4);
        vi.stubGlobal('navigator', {});
        expect(resolvePdfLayoutWorkerCount()).toBe(1);
        expect(resolvePdfLayoutWorkerCount(16)).toBe(4);
        expect(resolvePdfLayoutWorkerCount(2)).toBe(2);
        expect(resolvePdfLayoutWorkerCount(0)).toBe(1);
        expect(resolvePdfLayoutWorkerCount(8, 2)).toBe(2);
        expect(resolvePdfLayoutWorkerCount(8, 0)).toBe(1);

        // Direct handler error branches (Error & non-Error throw)
        const errRes = handlePdfComputeWorkerRequest({
            id: 99,
            kind: 'layout',
            payload: null as never,
        });
        expect(errRes.ok).toBe(false);
        const nonErrRes = handlePdfComputeWorkerRequest({
            id: 100,
            kind: 'layout',
            payload: {get atoms() { throw 'raw-layout-error'; }} as never,
        });
        expect(nonErrRes).toEqual({id: 100, ok: false, error: 'raw-layout-error'});

        // Default factory when Worker is undefined & lazy spawn when Worker constructor succeeds
        vi.stubGlobal('Worker', undefined);
        const noWorkerPool = createPdfComputeWorkerPool();
        expect(noWorkerPool.size).toBe(0);
        expect((await noWorkerPool.runLayout({atoms: [], graphics: [], width: 600, height: 800})).blocks).toEqual([]);
        expect(noWorkerPool.size).toBe(0);
        noWorkerPool.dispose();
        vi.stubGlobal('window', {});
        vi.stubGlobal('Worker', class {
            onmessage: ((event: MessageEvent<PdfComputeWorkerResponse>) => void) | null = null;
            onerror = null;
            postMessage = vi.fn((req: PdfComputeWorkerRequest) => {
                queueMicrotask(() => this.onmessage?.({data: handlePdfComputeWorkerRequest(req)} as MessageEvent<PdfComputeWorkerResponse>));
            });
            terminate = vi.fn();
        });
        const realDefaultPool = createPdfComputeWorkerPool();
        expect(realDefaultPool.size).toBe(0);
        expect((await realDefaultPool.runLayout({atoms: [], graphics: [], width: 600, height: 800})).blocks).toEqual([]);
        expect(realDefaultPool.size).toBe(1);
        realDefaultPool.dispose();

        // chrome.runtime.getURL path in extension pages (lazy spawned on first task)
        const createdUrls: unknown[] = [];
        vi.stubGlobal('chrome', {runtime: {getURL: (p: string) => `chrome-extension://ext-id/${p}`}});
        vi.stubGlobal('Worker', class {
            onmessage: ((event: MessageEvent<PdfComputeWorkerResponse>) => void) | null = null;
            onerror = null;
            postMessage = vi.fn((req: PdfComputeWorkerRequest) => {
                queueMicrotask(() => this.onmessage?.({data: handlePdfComputeWorkerRequest(req)} as MessageEvent<PdfComputeWorkerResponse>));
            });
            terminate = vi.fn();
            constructor(url: unknown) { createdUrls.push(url); }
        });
        const extWorkerPool = createPdfComputeWorkerPool();
        expect(extWorkerPool.size).toBe(0);
        expect(createdUrls).toEqual([]);
        await extWorkerPool.runLayout({atoms: [], graphics: [], width: 600, height: 800});
        expect(extWorkerPool.size).toBe(1);
        expect(createdUrls).toEqual(['chrome-extension://ext-id/pdfLayoutWorker.js']);
        extWorkerPool.dispose();
        vi.stubGlobal('chrome', undefined);

        // Main-thread fallback pool (when factory throws / returns null)
        const fallbackPool = createPdfComputeWorkerPool({
            maxWorkers: 2,
            createWorker: () => { throw new Error('blocked'); },
        });
        expect(fallbackPool.size).toBe(0);
        const layoutFallback = await fallbackPool.runLayout({atoms: [], graphics: [], width: 600, height: 800});
        expect(layoutFallback.blocks).toEqual([]);
        // Subsequent task hits spawnExhausted fast-path immediately
        expect((await fallbackPool.runLayout({atoms: [], graphics: [], width: 600, height: 800})).blocks).toEqual([]);
        const stripFallback = await fallbackPool.runStrip({
            bytes: new TextEncoder().encode('BT (Hi) Tj ET'),
            options: {
                mode: 'erase-inside',
                targetRects: [],
                toPageMatrix: [1, 0, 0, 1, 0, 0],
                fontMetrics: new Map(),
            },
        });
        expect(stripFallback.ok).toBe(true);
        const aborted = new AbortController();
        aborted.abort();
        await expect(fallbackPool.runLayout({atoms: [], graphics: [], width: 600, height: 800}, aborted.signal)).rejects.toThrow(/取消/u);
        expect((await fallbackPool.runStripBatch({
            bytes: new Uint8Array(8),
            regions: [],
            options: {toPageMatrix: [1, 0, 0, 1, 0, 0], fontMetrics: new Map()},
        })).ok).toBe(true);
        expect(await fallbackPool.runScanGraphics({
            pixels: {width: 8, height: 8, data: new Uint8ClampedArray(8 * 8 * 4).fill(255)},
            pointsPerPixel: 1,
        })).toEqual([]);
        fallbackPool.dispose();
        fallbackPool.dispose();

        // Worker-backed pool with real in-process worker port (exercises lazy spawn, transferables, queue, concurrency, error fallback, abort, dispose)
        vi.stubGlobal('navigator', {hardwareConcurrency: 4});
        let workerIndex = 0;
        let failNextPost = false;
        let triggerNextOnError = false;
        let simulateDetachOnError = false;
        let holdNext = false;
        const heldReplies: Array<() => void> = [];
        const createdPorts: PdfWorkerPort[] = [];
        const receivedTransfers: Array<{req: PdfComputeWorkerRequest; transfer?: Transferable[]}> = [];
        const makeMockWorker = (): PdfWorkerPort => {
            const idx = workerIndex++;
            const port: PdfWorkerPort = {
                onmessage: null,
                onerror: null,
                postMessage(req: PdfComputeWorkerRequest, transfer?: Transferable[]) {
                    receivedTransfers.push({req, transfer});
                    if (failNextPost) {
                        failNextPost = false;
                        throw new Error('postMessage failed');
                    }
                    if (triggerNextOnError) {
                        triggerNextOnError = false;
                        if (simulateDetachOnError && req.kind === 'strip') {
                            simulateDetachOnError = false;
                            // Simulate browser transferring/detaching the backing ArrayBuffer
                            (req.payload as {bytes: Uint8Array}).bytes = new Uint8Array(0);
                        }
                        queueMicrotask(() => port.onerror?.({message: `worker ${idx} crashed`}));
                        return;
                    }
                    const deliver = () => {
                        const res: PdfComputeWorkerResponse = handlePdfComputeWorkerRequest(req);
                        port.onmessage?.({data: res} as MessageEvent<PdfComputeWorkerResponse>);
                    };
                    if (holdNext) {
                        heldReplies.push(deliver);
                    } else {
                        queueMicrotask(deliver);
                    }
                },
                terminate: vi.fn(),
            };
            createdPorts.push(port);
            return port;
        };

        const pool = createPdfComputeWorkerPool({maxWorkers: 2, createWorker: makeMockWorker});
        expect(pool.size).toBe(0);

        // Single sequential task spawns at most 1 worker
        const singleLayout = await pool.runLayout({atoms: [], graphics: [], width: 600, height: 800});
        expect(singleLayout.blocks).toEqual([]);
        expect(pool.size).toBe(1);

        // Concurrent tasks spawn up to maxWorkers=2; strip transfers a safe copy by default
        const unownedBytes = new TextEncoder().encode('BT (Hello) Tj ET');
        const [l1, s1] = await Promise.all([
            pool.runLayout({atoms: [], graphics: [], width: 600, height: 800}),
            pool.runStrip({
                bytes: unownedBytes,
                options: {
                    mode: 'erase-inside',
                    targetRects: [],
                    toPageMatrix: [1, 0, 0, 1, 0, 0],
                    fontMetrics: new Map(),
                },
            }),
        ]);
        expect(pool.size).toBe(2);
        expect(l1.blocks).toEqual([]);
        expect(s1.ok).toBe(true);
        const unownedPost = receivedTransfers.at(-1)!;
        expect(unownedPost.transfer).toHaveLength(1);
        expect(unownedPost.transfer![0]).not.toBe(unownedBytes.buffer);
        expect(unownedBytes.byteLength).toBeGreaterThan(0);

        // Sliced view with transferBytes: true still copies to a fresh full buffer so caller backing buffer is untouched
        const backing = new ArrayBuffer(32);
        const slicedView = new Uint8Array(backing, 4, 16);
        slicedView.set(new TextEncoder().encode('BT (Slice) Tj ET'));
        const slicedRes = await pool.runStrip({
            bytes: slicedView,
            transferBytes: true,
            options: {mode: 'erase-inside', targetRects: [], toPageMatrix: [1, 0, 0, 1, 0, 0], fontMetrics: new Map()},
        });
        expect(slicedRes.ok).toBe(true);
        const slicedPost = receivedTransfers.at(-1)!;
        expect(slicedPost.transfer).toHaveLength(1);
        expect(slicedPost.transfer![0]).not.toBe(backing);

        // Full-buffer view with transferBytes: true transfers caller's exact ArrayBuffer zero-copy
        const ownedBytes = new TextEncoder().encode('BT (Owned) Tj ET');
        const ownedRes = await pool.runStrip({
            bytes: ownedBytes,
            transferBytes: true,
            options: {mode: 'erase-inside', targetRects: [], toPageMatrix: [1, 0, 0, 1, 0, 0], fontMetrics: new Map()},
        });
        expect(ownedRes.ok).toBe(true);
        const ownedPost = receivedTransfers.at(-1)!;
        expect(ownedPost.transfer).toEqual([ownedBytes.buffer]);

        // Dedicated pool verifies worker.onerror terminates & evicts dead slot instead of redispatching to it
        const errorPool = createPdfComputeWorkerPool({maxWorkers: 2, createWorker: makeMockWorker});
        triggerNextOnError = true;
        simulateDetachOnError = true;
        await expect(errorPool.runStrip({
            bytes: new TextEncoder().encode('BT (Crash) Tj ET'),
            transferBytes: true,
            options: {mode: 'erase-inside', targetRects: [], toPageMatrix: [1, 0, 0, 1, 0, 0], fontMetrics: new Map()},
        })).rejects.toThrow(/移交/u);
        const deadPort = createdPorts.at(-1)!;
        expect(deadPort.terminate).toHaveBeenCalledOnce();
        expect(errorPool.size).toBe(0);
        // Subsequent task falls back cleanly without redispatching to terminated worker
        expect((await errorPool.runLayout({atoms: [], graphics: [], width: 500, height: 700})).blocks).toEqual([]);
        expect(deadPort.onmessage).toBeNull();
        expect(deadPort.onerror).toBeNull();
        errorPool.dispose();

        // If worker crashes with transferBytes: true while buffer is still intact (not detached), fallback succeeds
        const intactErrorPool = createPdfComputeWorkerPool({maxWorkers: 1, createWorker: makeMockWorker});
        triggerNextOnError = true;
        expect((await intactErrorPool.runStrip({
            bytes: new TextEncoder().encode('BT (Intact) Tj ET'),
            transferBytes: true,
            options: {mode: 'erase-inside', targetRects: [], toPageMatrix: [1, 0, 0, 1, 0, 0], fontMetrics: new Map()},
        })).ok).toBe(true);
        expect(intactErrorPool.size).toBe(0);
        intactErrorPool.dispose();

        // postMessage throw -> main-thread fallback on healthy pool
        failNextPost = true;
        expect((await pool.runLayout({atoms: [], graphics: [], width: 500, height: 700})).blocks).toEqual([]);

        // 连续错误计数在任务成功后归零，偶发错误不会永久耗尽 Worker 池
        const recoverPool = createPdfComputeWorkerPool({maxWorkers: 1, createWorker: makeMockWorker});
        for (let i = 0; i < 2; i += 1) {
            triggerNextOnError = true;
            expect((await recoverPool.runLayout({atoms: [], graphics: [], width: 100, height: 100})).blocks).toEqual([]);
        }
        expect((await recoverPool.runLayout({atoms: [], graphics: [], width: 100, height: 100})).blocks).toEqual([]);
        expect(recoverPool.size).toBe(1);
        for (let i = 0; i < 2; i += 1) {
            triggerNextOnError = true;
            expect((await recoverPool.runLayout({atoms: [], graphics: [], width: 100, height: 100})).blocks).toEqual([]);
        }
        expect((await recoverPool.runLayout({atoms: [], graphics: [], width: 100, height: 100})).blocks).toEqual([]);
        expect(recoverPool.size).toBe(1);
        recoverPool.dispose();

        // worker.onerror on healthy layout task -> terminates slot & falls back cleanly
        const layoutErrorPool = createPdfComputeWorkerPool({maxWorkers: 1, createWorker: makeMockWorker});
        triggerNextOnError = true;
        expect((await layoutErrorPool.runLayout({atoms: [], graphics: [], width: 500, height: 700})).blocks).toEqual([]);
        expect(layoutErrorPool.size).toBe(0);
        layoutErrorPool.dispose();

        // worker.onerror where fallback synchronously disposes the pool before slot splice runs
        const selfDisposePool = createPdfComputeWorkerPool({maxWorkers: 1, createWorker: makeMockWorker});
        triggerNextOnError = true;
        const selfDisposeWork = selfDisposePool.runLayout({get atoms() { selfDisposePool.dispose(); return []; }, graphics: [], width: 100, height: 100});
        // Run worker postMessage with getter evaluated once on serialize; instead trigger dispose via thrown fallback error caught by caller or mock
        await expect(selfDisposeWork).resolves.toBeDefined();
        selfDisposePool.dispose();

        // Default createWorker path when Worker & window exist (CSP throw falls back on first task)
        vi.stubGlobal('window', {});
        vi.stubGlobal('Worker', class { constructor() { throw new Error('csp'); } });
        const cspPool = createPdfComputeWorkerPool({maxWorkers: 1});
        expect(cspPool.size).toBe(0);
        expect((await cspPool.runLayout({atoms: [], graphics: [], width: 200, height: 200})).blocks).toEqual([]);
        expect(cspPool.size).toBe(0);
        cspPool.dispose();

        // Factory returning null on 2nd concurrent spawn keeps using the 1 active worker sequentially
        let spawned = 0;
        const singleCapPool = createPdfComputeWorkerPool({
            maxWorkers: 2,
            createWorker: () => (spawned++ === 0 ? makeMockWorker() : null as never),
        });
        const [capA, capB] = await Promise.all([
            singleCapPool.runLayout({atoms: [], graphics: [], width: 100, height: 100}),
            singleCapPool.runLayout({atoms: [], graphics: [], width: 100, height: 100}),
        ]);
        expect(capA.blocks).toEqual([]);
        expect(capB.blocks).toEqual([]);
        expect(singleCapPool.size).toBe(1);
        singleCapPool.dispose();

        // Fallback error propagation when postMessage throws and fallback also throws
        failNextPost = true;
        await expect(pool.runLayout(null as never)).rejects.toThrow();

        // Worker returns ok:false -> rejects cleanly
        await expect(pool.runLayout(null as never)).rejects.toThrow();

        // Unknown response id & idle onerror are safely ignored
        createdPorts[0]!.onmessage?.({data: {id: 99999, ok: true, result: {blocks: [], preservedRegions: []}}} as unknown as MessageEvent<PdfComputeWorkerResponse>);
        createdPorts[0]!.onerror?.({message: 'idle error'});

        // 3 consecutive runtime worker errors exhaust spawning and fall back cleanly
        const exhaustPool = createPdfComputeWorkerPool({maxWorkers: 1, createWorker: makeMockWorker});
        for (let i = 0; i < 3; i += 1) {
            triggerNextOnError = true;
            expect((await exhaustPool.runLayout({atoms: [], graphics: [], width: 100, height: 100})).blocks).toEqual([]);
        }
        expect(exhaustPool.size).toBe(0);
        expect((await exhaustPool.runLayout({atoms: [], graphics: [], width: 100, height: 100})).blocks).toEqual([]);
        expect(exhaustPool.size).toBe(0);
        exhaustPool.dispose();

        // Queued task abort, inflight task abort, & pool dispose cancel inflight/queued tasks
        holdNext = true;
        const inflightAbort = new AbortController();
        const pInflight1 = pool.runLayout({atoms: [], graphics: [], width: 100, height: 100}, inflightAbort.signal);
        const pInflight2 = pool.runLayout({atoms: [], graphics: [], width: 100, height: 100});
        const qAbort = new AbortController();
        const pQueuedAborted = pool.runLayout({atoms: [], graphics: [], width: 100, height: 100}, qAbort.signal);
        const pQueuedDisposed = pool.runLayout({atoms: [], graphics: [], width: 100, height: 100});
        // Abort the queued task FIRST while both slots are still busy so it is removed directly from queue
        qAbort.abort();
        await expect(pQueuedAborted).rejects.toThrow(/取消/u);
        // Now abort inflight slot 0 (which terminates slot 0 and dispatches pQueuedDisposed into a new slot)
        inflightAbort.abort();
        await expect(pInflight1).rejects.toThrow(/取消/u);
        // Add another task that remains queued when dispose() runs
        const pStillQueued = pool.runLayout({atoms: [], graphics: [], width: 100, height: 100});
        pool.dispose();
        await expect(pInflight2).rejects.toThrow(/释放/u);
        await expect(pQueuedDisposed).rejects.toThrow(/释放/u);
        await expect(pStillQueued).rejects.toThrow(/释放/u);
        // After dispose, falls back cleanly
        expect((await pool.runLayout({atoms: [], graphics: [], width: 100, height: 100})).blocks).toEqual([]);

        // Worker entrypoint (`pdfLayout.worker.ts`)
        const posted: Array<{msg: PdfComputeWorkerResponse; transfer?: Transferable[]}> = [];
        const scope = {
            onmessage: null as ((event: MessageEvent<PdfComputeWorkerRequest>) => void) | null,
            postMessage: (msg: PdfComputeWorkerResponse, transfer?: Transferable[]) => posted.push({msg, transfer}),
        };
        vi.stubGlobal('self', scope);
        startPdfLayoutWorker();
        scope.onmessage!({data: {id: 1, kind: 'layout', payload: {atoms: [], graphics: [], width: 300, height: 400}}} as unknown as MessageEvent<PdfComputeWorkerRequest>);
        scope.onmessage!({
            data: {
                id: 2,
                kind: 'strip',
                payload: {
                    bytes: new TextEncoder().encode('BT (Test) Tj ET'),
                    options: {mode: 'erase-inside', targetRects: [], toPageMatrix: [1, 0, 0, 1, 0, 0], fontMetrics: new Map()},
                },
            },
        } as unknown as MessageEvent<PdfComputeWorkerRequest>);
        scope.onmessage!({data: {id: 3, kind: 'layout', payload: null as never}} as unknown as MessageEvent<PdfComputeWorkerRequest>);
        scope.onmessage!({data: {id: 4, kind: 'layout', payload: {get atoms() { throw 'worker-non-error'; }} as never}} as unknown as MessageEvent<PdfComputeWorkerRequest>);
        // Sub-view bytes returned unmodified by strip -> does not transfer backing buffer
        const subRaw = new Uint8Array(new ArrayBuffer(32), 4, 13);
        subRaw.set(new TextEncoder().encode('BT (Test) Tj '));
        scope.onmessage!({
            data: {
                id: 5,
                kind: 'strip',
                payload: {
                    bytes: subRaw,
                    options: {mode: 'erase-inside', targetRects: [], toPageMatrix: [1, 0, 0, 1, 0, 0], fontMetrics: new Map()},
                },
            },
        } as unknown as MessageEvent<PdfComputeWorkerRequest>);
        expect(posted[0]!.msg.ok).toBe(true);
        expect(posted[1]!.msg.ok).toBe(true);
        expect(posted[1]!.transfer).toHaveLength(1);
        expect(posted[2]!.msg.ok).toBe(false);
        expect(posted[3]!.msg).toEqual({id: 4, ok: false, error: 'worker-non-error'});
        expect(posted[4]!.msg.ok).toBe(true);
        expect(posted[4]!.transfer).toHaveLength(0);

        // New Wave 2 RPCs: stripBatch (deduplicated Transferables), pagePipeline (with & without verticalText), scanGraphics
        const batchBytes = new TextEncoder().encode('BT /F1 10 Tf 10 10 Td (Batch) Tj ET');
        scope.onmessage!({
            data: {
                id: 6,
                kind: 'stripBatch',
                payload: {
                    bytes: batchBytes,
                    regions: [
                        {mode: 'erase-inside', targetRects: [], toPageMatrix: [1, 0, 0, 1, 0, 0]},
                        {mode: 'erase-inside', targetRects: [], toPageMatrix: [1, 0, 0, 1, 0, 0]},
                    ],
                    options: {toPageMatrix: [1, 0, 0, 1, 0, 0], fontMetrics: new Map()},
                },
            },
        } as unknown as MessageEvent<PdfComputeWorkerRequest>);
        // Both unmodified regions share the same raw buffer -> deduplicated to 1 Transferable!
        expect(posted[5]!.msg.ok).toBe(true);
        expect(posted[5]!.transfer).toHaveLength(1);

        const verticalTextPayload = {
            items: [
                {str: 'Model Accuracy Score', width: 80, height: 10, transform: [0, 10, -10, 0, 30, 120], fontName: 'f1'},
            ],
            styles: {f1: {fontFamily: 'sans-serif', ascent: 0.8, descent: -0.2}},
            transform: [1, 0, 0, -1, 0, 300],
        };
        scope.onmessage!({
            data: {
                id: 7,
                kind: 'pagePipeline',
                payload: {
                    atoms: [],
                    rawAtoms: [],
                    graphics: [
                        {kind: 'path', x: 40, y: 80, width: 180, height: 160},
                        {kind: 'path', x: 40, y: 260, width: 100, height: 2},
                    ],
                    width: 400,
                    height: 300,
                    verticalText: verticalTextPayload,
                },
            },
        } as unknown as MessageEvent<PdfComputeWorkerRequest>);
        expect(posted[6]!.msg.ok).toBe(true);
        expect((posted[6]!.msg as {result: {blocks: unknown[]; layoutBoundaries: unknown[]}}).result.layoutBoundaries).toHaveLength(1);
        expect((posted[6]!.msg as {result: {blocks: Array<{kind?: string}>}}).result.blocks.some(b => b.kind === 'figure-text')).toBe(true);

        scope.onmessage!({
            data: {
                id: 8,
                kind: 'pagePipeline',
                payload: {atoms: [], rawAtoms: [], graphics: [], width: 400, height: 300, maxLayoutBoundaries: 1},
            },
        } as unknown as MessageEvent<PdfComputeWorkerRequest>);
        expect(posted[7]!.msg.ok).toBe(true);

        const scanData = new Uint8ClampedArray(16 * 16 * 4).fill(255);
        scope.onmessage!({
            data: {id: 9, kind: 'scanGraphics', payload: {pixels: {width: 16, height: 16, data: scanData}, pointsPerPixel: 1}},
        } as unknown as MessageEvent<PdfComputeWorkerRequest>);
        expect(posted[8]!.msg.ok).toBe(true);
        expect((posted[8]!.msg as {result: unknown[]}).result).toEqual([]);

        // Pool API coverage: runStripBatch, runPagePipeline, runScanGraphics, promote(), prioritize
        holdNext = false;
        heldReplies.length = 0;
        const wave2Pool = createPdfComputeWorkerPool({maxWorkers: 1, createWorker: makeMockWorker});
        expect((await wave2Pool.runStripBatch({
            bytes: new TextEncoder().encode('BT (A) Tj ET'),
            regions: [{mode: 'erase-inside', targetRects: []}],
            options: {toPageMatrix: [1, 0, 0, 1, 0, 0], fontMetrics: new Map()},
        })).ok).toBe(true);
        expect((await wave2Pool.runPagePipeline({
            atoms: [], rawAtoms: [], graphics: [], width: 200, height: 200, verticalText: verticalTextPayload,
        })).preservedRegions).toEqual([]);
        expect((await wave2Pool.runPagePipeline({
            atoms: [], rawAtoms: [], graphics: [{kind: 'path', x: 0, y: 0, width: 20, height: 1}], width: 200, height: 200,
        })).layoutBoundaries).toHaveLength(1);
        const rawPixels = new Uint8ClampedArray(16 * 16 * 4).fill(255);
        expect(await wave2Pool.runScanGraphics({pixels: {width: 16, height: 16, data: rawPixels}, pointsPerPixel: 1, transferPixels: true})).toEqual([]);
        const slicePixels = new Uint8ClampedArray(new ArrayBuffer(16 * 16 * 4 + 8), 4, 16 * 16 * 4).fill(255);
        expect(await wave2Pool.runScanGraphics({pixels: {width: 16, height: 16, data: slicePixels}, pointsPerPixel: 1})).toEqual([]);
        expect(handlePdfComputeWorkerRequest({
            id: 10, kind: 'stripBatch', payload: {bytes: new TextEncoder().encode('BT (B) Tj ET'), regions: [], options: {toPageMatrix: [1, 0, 0, 1, 0, 0], fontMetrics: new Map()}},
        }).ok).toBe(true);
        expect(handlePdfComputeWorkerRequest({
            id: 11, kind: 'scanGraphics', payload: {pixels: {width: 16, height: 16, data: new Uint8ClampedArray(16 * 16 * 4).fill(255)}, pointsPerPixel: 1},
        }).ok).toBe(true);

        // Queue promotion & prioritize ordering
        holdNext = true;
        wave2Pool.promote('empty');
        const dispatchOrder: number[] = [];
        const pHold = wave2Pool.runLayout({atoms: [], graphics: [], width: 100, height: 100}, undefined, {priorityKey: 1});
        const pLow = wave2Pool.runLayout({atoms: [], graphics: [], width: 100, height: 100}, undefined, {priorityKey: 2});
        const pPromoted = wave2Pool.runLayout({atoms: [], graphics: [], width: 100, height: 100}, undefined, {priorityKey: 3});
        const pUrgent = wave2Pool.runLayout({atoms: [], graphics: [], width: 100, height: 100}, undefined, {priorityKey: 4, prioritize: true});
        wave2Pool.promote('no-match');
        wave2Pool.promote(3);
        const origPost = createdPorts.at(-1)!.postMessage;
        createdPorts.at(-1)!.postMessage = (req, transfer) => {
            dispatchOrder.push(req.id);
            origPost(req, transfer);
        };
        holdNext = false;
        while (heldReplies.length) heldReplies.shift()!();
        await Promise.all([pHold, pLow, pPromoted, pUrgent]);
        // Expected order in queue after prioritize(4) then promote(3): [3 (id 8), 4 (id 9), 2 (id 7)]
        expect(dispatchOrder).toEqual([8, 9, 7]);
        wave2Pool.dispose();

        // Fallback detach error on scanGraphics & stripBatch
        const crashScanPool = createPdfComputeWorkerPool({maxWorkers: 1, createWorker: makeMockWorker});
        const savedPortFactory = createdPorts.length;
        const makeCrashPort = (kind: 'scanGraphics' | 'stripBatch'): PdfWorkerPort => ({
            onmessage: null,
            onerror: null,
            postMessage(req) {
                if (kind === 'scanGraphics' && req.kind === 'scanGraphics') {
                    (req.payload.pixels as {data: Uint8ClampedArray}).data = new Uint8ClampedArray(0);
                } else if (kind === 'stripBatch' && req.kind === 'stripBatch') {
                    (req.payload as {bytes: Uint8Array}).bytes = new Uint8Array(0);
                }
                queueMicrotask(() => this.onerror?.({message: 'detached'}));
            },
            terminate: vi.fn(),
        });
        void savedPortFactory;
        const scanCrashPool = createPdfComputeWorkerPool({maxWorkers: 1, createWorker: () => makeCrashPort('scanGraphics')});
        await expect(scanCrashPool.runScanGraphics({
            pixels: {width: 8, height: 8, data: new Uint8ClampedArray(8 * 8 * 4)}, pointsPerPixel: 1, transferPixels: true,
        })).rejects.toThrow(/移交/u);
        scanCrashPool.dispose();
        const batchCrashPool = createPdfComputeWorkerPool({maxWorkers: 1, createWorker: () => makeCrashPort('stripBatch')});
        await expect(batchCrashPool.runStripBatch({
            bytes: new Uint8Array(8), transferBytes: true, regions: [], options: {toPageMatrix: [1, 0, 0, 1, 0, 0], fontMetrics: new Map()},
        })).rejects.toThrow(/移交/u);
        batchCrashPool.dispose();
        crashScanPool.dispose();
    });
});

describe('Wave 2B-3 Heavy Compute: Manga Async ImageBitmap Preprocess & Worker Patch', () => {
    it('uses zero-encode createImageBitmap in preparePreprocessedOcrInputAsync and falls back cleanly to DataURL', async () => {
        // No transform needed
        const passthrough = await preparePreprocessedOcrInputAsync('data:image/png;base64,AA==', undefined, 1200, 800, 'image');
        expect(passthrough.plan.needsTransform).toBe(false);
        passthrough.dispose();

        const closeSpy = vi.fn();
        const fakeBitmap = {width: 420, height: 220, close: closeSpy} as unknown as ImageBitmap;
        const ctx = {fillStyle: '', fillRect: vi.fn(), imageSmoothingEnabled: false, imageSmoothingQuality: '', drawImage: vi.fn()};
        const makeCanvas = (withCtx: boolean, throwDataUrl = false) => ({
            width: 0,
            height: 0,
            getContext: () => {
                if (throwDataUrl && !withCtx) throw new Error('ctx fail');
                return withCtx ? ctx : null;
            },
            toDataURL: () => {
                if (throwDataUrl) throw new Error('tainted');
                return 'data:image/png;base64,ENCODED';
            },
        });
        let nextCanvas = makeCanvas(true);
        vi.stubGlobal('document', {createElement: () => nextCanvas});
        vi.stubGlobal('createImageBitmap', vi.fn(async () => fakeBitmap));

        const img = {naturalWidth: 200, naturalHeight: 100} as unknown as HTMLImageElement;
        const bitmapResult = await preparePreprocessedOcrInputAsync('data:image/png;base64,SRC', img, 200, 100, 'area');
        expect(bitmapResult.imageBitmap).toBe(fakeBitmap);
        expect(bitmapResult.width).toBe(420);
        expect(bitmapResult.height).toBe(220);
        bitmapResult.dispose();
        expect(closeSpy).toHaveBeenCalledOnce();

        // Fallback when createImageBitmap is unavailable -> DataURL
        vi.stubGlobal('createImageBitmap', undefined);
        nextCanvas = makeCanvas(true);
        const noBitmapFallback = await preparePreprocessedOcrInputAsync('data:image/png;base64,SRC', img, 200, 100, 'area');
        expect(noBitmapFallback.imageBitmap).toBeUndefined();
        expect(noBitmapFallback.image).toBe('data:image/png;base64,ENCODED');
        noBitmapFallback.dispose();

        // Fallback when createImageBitmap throws -> DataURL
        vi.stubGlobal('createImageBitmap', vi.fn(async () => { throw new Error('gpu fail'); }));
        nextCanvas = makeCanvas(true);
        const dataUrlFallback = await preparePreprocessedOcrInputAsync('data:image/png;base64,SRC', img, 200, 100, 'area');
        expect(dataUrlFallback.imageBitmap).toBeUndefined();
        expect(dataUrlFallback.image).toBe('data:image/png;base64,ENCODED');
        dataUrlFallback.dispose();

        // Fallback when context is null / throws / toDataURL throws (invoke dispose on each)
        nextCanvas = makeCanvas(false, false);
        const noCtx = await preparePreprocessedOcrInputAsync('data:src', img, 200, 100, 'area');
        expect(noCtx.plan.needsTransform).toBe(false);
        noCtx.dispose();
        nextCanvas = makeCanvas(false, true);
        const throwCtx = await preparePreprocessedOcrInputAsync('data:src', img, 200, 100, 'area');
        expect(throwCtx.plan.needsTransform).toBe(false);
        throwCtx.dispose();
        nextCanvas = makeCanvas(true, true);
        const throwUrl = await preparePreprocessedOcrInputAsync('data:src', img, 200, 100, 'area');
        expect(throwUrl.plan.needsTransform).toBe(false);
        throwUrl.dispose();
    });

    it('transfers pixels & output buffers zero-copy for apply-patch in mangaInferenceClient', async () => {
        const postedTransfers: Transferable[][] = [];
        const client = createMangaInferenceClient(() => {
            const mockWorker = {
                onmessage: null as ((event: MessageEvent) => void) | null,
                onerror: null as ((event: ErrorEvent) => void) | null,
                postMessage(msg: {requestId: number; applyPatch?: {pixels: Uint8ClampedArray}}, transfer?: Transferable[]) {
                    postedTransfers.push(transfer ?? []);
                    queueMicrotask(() => {
                        mockWorker.onmessage?.({data: {requestId: msg.requestId, success: true, result: msg.applyPatch!.pixels}} as MessageEvent);
                    });
                },
                terminate: vi.fn(),
            };
            return mockWorker as unknown as Worker;
        });
        const pixels = new Uint8ClampedArray(64 * 64 * 4).fill(255);
        const region = {text: 'Hi', bbox: {x0: 10, y0: 10, x1: 30, y1: 30}, fontSize: 12};
        const mapping = createMangaPatch(pixels, 64, 64, region);
        const output = new Float32Array(mapping.patch.width * mapping.patch.height * 3).fill(1);
        const res = await client.request<Uint8ClampedArray>({
            type: 'apply-patch',
            applyPatch: {pixels, width: 64, region, mapping, output},
        });
        expect(res).toBeInstanceOf(Uint8ClampedArray);
        expect(postedTransfers[0]).toHaveLength(2);
        // Sub-view does not transfer full backing buffer
        const subPixels = new Uint8ClampedArray(new ArrayBuffer(64 * 64 * 4 + 16), 4, 64 * 64 * 4);
        await client.request<Uint8ClampedArray>({
            type: 'apply-patch',
            applyPatch: {pixels: subPixels, width: 64, region, mapping, output: new Float32Array(new ArrayBuffer(output.byteLength + 16), 4, output.length)},
        });
        expect(postedTransfers[1]).toHaveLength(0);
        client.dispose();
    });

    it('executes apply-patch directly inside mangaInference.worker with zero-copy Transferable return', async () => {
        vi.resetModules();
        const replies: Array<{msg: unknown; transfer?: Transferable[]}> = [];
        const scope = {
            onmessage: null as ((event: MessageEvent) => void) | null,
            postMessage: (msg: unknown, transfer?: Transferable[]) => replies.push({msg, transfer}),
            location: {href: 'chrome-extension://test/mangaInferenceWorker.js'},
        };
        vi.stubGlobal('self', scope);
        vi.stubGlobal('navigator', {});
        const {startMangaInferenceWorker} = await import('@/src/features/image-translation/runtime/offscreen/mangaInference.worker');
        startMangaInferenceWorker();
        const pixels = new Uint8ClampedArray(64 * 64 * 4).fill(255);
        const region = {text: 'Hi', bbox: {x0: 10, y0: 10, x1: 30, y1: 30}, fontSize: 12};
        const mapping = createMangaPatch(pixels, 64, 64, region);
        const output = new Float32Array(mapping.patch.width * mapping.patch.height * 3).fill(1);
        scope.onmessage!({data: {requestId: 1, type: 'apply-patch', cpu: false, applyPatch: {pixels, width: 64, region, mapping, output}}} as MessageEvent);
        // Queue a second apply-patch and cancel it before it executes to cover signal.aborted guard
        scope.onmessage!({data: {requestId: 2, type: 'apply-patch', cpu: false, applyPatch: {pixels, width: 64, region, mapping, output}}} as MessageEvent);
        scope.onmessage!({data: {requestId: 2, type: 'cancel', cpu: false}} as MessageEvent);
        await vi.waitFor(() => expect(replies).toHaveLength(2));
        expect(replies[0]!.msg).toMatchObject({requestId: 1, success: true});
        expect(replies[0]!.transfer).toHaveLength(1);
        expect(replies[1]!.msg).toMatchObject({requestId: 2, success: false, aborted: true});
    });
});

describe('Wave 2B-3 Heavy Compute: Video local-media Direct Binary Channel & Kuromoji Cache', () => {
    it('transfers Int16Array PCM directly over BroadcastChannel bypassing Base64+SW and falls back cleanly', async () => {
        // In-memory BroadcastChannel hub for deterministic testing
        const peers = new Map<string, Set<MockChannel>>();
        class MockChannel {
            onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
            constructor(public readonly name: string) {
                if (!peers.has(name)) peers.set(name, new Set());
                peers.get(name)!.add(this);
            }
            postMessage(data: unknown) {
                for (const peer of peers.get(this.name) ?? []) {
                    if (peer === this) continue;
                    queueMicrotask(() => peer.onmessage?.({data} as MessageEvent<unknown>));
                }
            }
            close() {
                peers.get(this.name)?.delete(this);
            }
        }
        vi.stubGlobal('BroadcastChannel', MockChannel);

        // Encode/decode parity
        const pcmFloat = new Float32Array([-1, -0.5, 0, 0.5, 1]);
        const pcm16 = encodePcmFloat32ToInt16(pcmFloat);
        expect(pcm16).toBeInstanceOf(Int16Array);
        const restored = convertPcm16ToWhisperFloat32(pcm16);
        expect(restored[0]).toBeCloseTo(-1, 3);
        expect(restored[2]).toBe(0);
        expect(restored[4]).toBeCloseTo(1, 3);

        const channelName = 'test-direct-binary-ch';
        const transcribeSpy = vi.fn(async (req: {audioPcm16?: Int16Array}) => {
            expect(req.audioPcm16).toBeInstanceOf(Int16Array);
            return {text: 'Direct hello', segments: [{startMs: 0, endMs: 1000, text: 'Direct hello'}], model: 'whisper-tiny'};
        });
        expect(installLocalMediaBinaryChannel(channelName, transcribeSpy as never)).toBe(true);

        const transport = createDirectBinaryTranscriptionTransport(channelName, 100, 1000)!;
        const controller = new AbortController();
        const directRes = await transport.transcribePcm16({
            streamId: 's1',
            model: 'whisper-tiny',
            sourceLanguage: 'en',
            pcm16,
            signal: controller.signal,
        });
        expect(directRes).toMatchObject({text: 'Direct hello'});
        expect(transcribeSpy).toHaveBeenCalledOnce();

        // Session uses direct binary transport with 0 Base64 transcription IPC messages
        const ipcMessages: unknown[] = [];
        const session = new LocalMediaTranscriptionSession({
            send: async (msg) => {
                ipcMessages.push(msg);
                const type = (msg as {type?: string}).type;
                if (type === VIDEO_LOCAL_TRANSCRIPTION_STATE_MESSAGE) return {success: true, models: ['tiny']};
                return {success: true};
            },
            translate: async (t) => `译:${t}`,
            getModel: () => 'tiny',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-CN',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            directBinary: transport,
            decode: {
                decodeAudioData: async () => {
                    const pcm = new Float32Array(16_000);
                    for (let i = 0; i < pcm.length; i += 1) pcm[i] = Math.sin((i / 16_000) * 440 * Math.PI * 2) * 0.25;
                    return {
                        numberOfChannels: 1,
                        sampleRate: 16_000,
                        duration: 1,
                        length: 16_000,
                        getChannelData: () => pcm,
                    } as unknown as AudioBuffer;
                },
            },
            onUpdate: () => undefined,
        });
        const ok = await session.transcribe({arrayBuffer: async () => new ArrayBuffer(8)}, false);
        expect(ok).toBe(true);
        expect(session.getSnapshot().cues[0]?.text).toBe('Direct hello');
        expect(ipcMessages.some((m) => (m as {type?: string}).type === 'fluentReadTranscribeLocalVideoAudio')).toBe(false);

        // Backend error propagation (Error & non-Error & empty error message) + ignored noise messages on both ends
        const probePeer = new MockChannel(channelName);
        probePeer.postMessage(null);
        probePeer.postMessage({requestId: 'unknown-id', kind: 'pong'});
        probePeer.postMessage({requestId: 'x', kind: 'transcribe-pcm16', pcm16: 'not-int16'});
        probePeer.close();
        transcribeSpy.mockRejectedValueOnce(new Error('whisper busy'));
        await expect(transport.transcribePcm16({
            streamId: 's1',
            model: 'tiny',
            sourceLanguage: 'en',
            pcm16,
            signal: controller.signal,
        })).rejects.toThrow('whisper busy');
        transcribeSpy.mockRejectedValueOnce('');
        await expect(transport.transcribePcm16({
            streamId: 's1',
            model: 'tiny',
            sourceLanguage: 'en',
            pcm16,
            signal: controller.signal,
        })).rejects.toThrow('本地离线识别失败');

        // Active request aborted mid-flight & active request resolved null when transport.close() runs
        const midAbort = new AbortController();
        let markMidStarted!: () => void;
        const midStarted = new Promise<void>((r) => { markMidStarted = r; });
        transcribeSpy.mockImplementationOnce(() => {
            markMidStarted();
            return new Promise(() => undefined);
        });
        const pMidAbort = transport.transcribePcm16({
            streamId: 's1', model: 'tiny', sourceLanguage: 'en', pcm16, signal: midAbort.signal,
        });
        await midStarted;
        midAbort.abort();
        expect(await pMidAbort).toBeNull();

        // Noise message matching an active requestId but non-result kind is ignored before close
        let seenPcmReqId = '';
        const spyPeer = new MockChannel(channelName);
        spyPeer.onmessage = (ev) => {
            const msg = ev.data as {kind?: string; requestId?: string};
            if (msg?.kind === 'transcribe-pcm16' && msg.requestId) {
                seenPcmReqId = msg.requestId;
                spyPeer.postMessage({kind: 'unknown', requestId: seenPcmReqId});
            }
        };
        transcribeSpy.mockImplementationOnce(() => new Promise(() => undefined));
        const pClosePending = transport.transcribePcm16({
            streamId: 's1', model: 'tiny', sourceLanguage: 'en', pcm16, signal: controller.signal,
        });
        await vi.waitFor(() => expect(seenPcmReqId).toBeTruthy());
        spyPeer.close();
        transport.close();
        expect(await pClosePending).toBeNull();
        transport.close();
        expect(await transport.transcribePcm16({
            streamId: 's1', model: 'tiny', sourceLanguage: 'en', pcm16, signal: controller.signal,
        })).toBeNull();
        disposeLocalMediaBinaryChannel();

        // Extension-origin ownedDirectTransport branch inside LocalMediaTranscriptionSession
        vi.stubGlobal('window', {location: {protocol: 'chrome-extension:'}, setTimeout, clearTimeout});
        const extSession = new LocalMediaTranscriptionSession({
            send: async (msg) => {
                const type = (msg as {type?: string}).type;
                if (type === VIDEO_LOCAL_TRANSCRIPTION_STATE_MESSAGE) return {success: true, models: ['tiny']};
                return {success: true, text: 'Fallback hello', segments: [{startMs: 0, endMs: 1000, text: 'Fallback hello'}]};
            },
            translate: async (t) => t,
            getModel: () => 'tiny',
            getSourceLanguage: () => 'en',
            getTargetLanguage: () => 'zh-CN',
            getProvider: () => 'browser',
            getNativeBaseUrl: () => '',
            decode: {
                decodeAudioData: async () => {
                    const pcm = new Float32Array(16_000);
                    for (let i = 0; i < pcm.length; i += 1) pcm[i] = Math.sin((i / 16_000) * 440 * Math.PI * 2) * 0.25;
                    return {numberOfChannels: 1, sampleRate: 16_000, duration: 1, length: 16_000, getChannelData: () => pcm} as unknown as AudioBuffer;
                },
            },
            onUpdate: () => undefined,
        });
        expect(await extSession.transcribe({arrayBuffer: async () => new ArrayBuffer(8)}, false)).toBe(true);

        // Handshake timeout when no Offscreen listener exists -> returns null for Base64 fallback
        const orphan = createDirectBinaryTranscriptionTransport('test-orphan-ch', 15, 50)!;
        expect(await orphan.transcribePcm16({
            streamId: 's2', model: 'whisper-tiny', sourceLanguage: 'en', pcm16, signal: controller.signal,
        })).toBeNull();
        orphan.close();

        // Request timeout & non-matching messages on active channel
        const slowCh = 'test-slow-binary-ch';
        installLocalMediaBinaryChannel(slowCh, () => new Promise(() => undefined));
        const slowTransport = createDirectBinaryTranscriptionTransport(slowCh, 100, 20)!;
        expect(await slowTransport.transcribePcm16({
            streamId: 's3', model: 'tiny', sourceLanguage: 'en', pcm16, signal: controller.signal,
        })).toBeNull();
        slowTransport.close();
        disposeLocalMediaBinaryChannel();

        // Post-dispose late response skips postMessage; InvalidStateError ignored; other errors rethrown
        const closedCh = 'test-closed-binary-ch';
        let finishLate!: (value: {text: string; segments: []; model: string}) => void;
        installLocalMediaBinaryChannel(closedCh, () => new Promise((resolve) => { finishLate = resolve; }));
        const closedPeer = new MockChannel(closedCh);
        const closedPeerPost = vi.spyOn(MockChannel.prototype, 'postMessage');
        closedPeer.onmessage = () => undefined;
        closedPeer.postMessage({kind: 'transcribe-pcm16', requestId: 'late-1', pcm16});
        await vi.waitFor(() => expect(typeof finishLate).toBe('function'));
        closedPeerPost.mockClear();
        disposeLocalMediaBinaryChannel();
        finishLate({text: 'too late', segments: [], model: 'tiny'});
        await new Promise((r) => setTimeout(r, 10));
        expect(closedPeerPost).not.toHaveBeenCalled();

        closedPeerPost.mockRestore();
        let serverPostError: unknown = new DOMException('Channel closed', 'InvalidStateError');
        const originalPost = MockChannel.prototype.postMessage;
        MockChannel.prototype.postMessage = function (this: MockChannel, data: unknown) {
            if (this.name === 'test-err-binary-ch' && (data as {kind?: string})?.kind === 'pong') {
                throw serverPostError;
            }
            return originalPost.call(this, data);
        };
        try {
            installLocalMediaBinaryChannel('test-err-binary-ch');
            const errPeer = new MockChannel('test-err-binary-ch');
            const serverChannel = [...peers.get('test-err-binary-ch')!].find((c) => c !== errPeer)!;
            expect(() => serverChannel.onmessage?.({data: {kind: 'ping', requestId: 'p-closed'}} as MessageEvent<unknown>)).not.toThrow();
            serverPostError = new Error('post boom');
            expect(() => serverChannel.onmessage?.({data: {kind: 'ping', requestId: 'p-boom'}} as MessageEvent<unknown>)).toThrow('post boom');
            errPeer.close();
            disposeLocalMediaBinaryChannel();
        } finally {
            MockChannel.prototype.postMessage = originalPost;
        }

        // Direct audioPcm16 fast path inside transcribeLocalVideoAudio (empty Int16Array short-circuits cleanly)
        const emptyDirect = await transcribeLocalVideoAudio({
            streamId: 'direct-pcm-empty',
            model: 'tiny',
            sourceLanguage: 'en',
            audioPcm16: new Int16Array(0),
        });
        expect(emptyDirect.text).toBe('');

        // Unavailable BroadcastChannel
        vi.stubGlobal('BroadcastChannel', undefined);
        expect(installLocalMediaBinaryChannel()).toBe(false);
        expect(createDirectBinaryTranscriptionTransport()).toBeNull();
    });

    it('caches decompressed Kuromoji .dat ArrayBuffers in IndexedDB and falls back when IDB is unavailable', async () => {
        const store = new Map<string, ArrayBuffer>();
        const decompressSpy = vi.fn(async (bytes: ArrayBuffer) => bytes);
        const memCache = {
            get: vi.fn(async (key: string) => store.get(key) ?? null),
            put: vi.fn(async (key: string, bytes: ArrayBuffer) => { store.set(key, bytes); }),
        };

        // Test IDB helper when indexedDB is undefined
        vi.stubGlobal('indexedDB', undefined);
        const noIdbCache = createIdbDecompressedDictionaryCache('test-no-idb');
        expect(await noIdbCache.get('k')).toBeNull();
        await noIdbCache.put('k', new ArrayBuffer(4));

        // Test IDB helper with mock indexedDB (success + upgrade + error branches)
        const idbRecords = new Map<string, unknown>();
        const mockDb = {
            objectStoreNames: {contains: vi.fn(() => false)},
            createObjectStore: vi.fn(),
            transaction: vi.fn(() => ({
                objectStore: () => ({
                    get: (key: string) => {
                        const req: Record<string, unknown> = {};
                        queueMicrotask(() => {
                            req.result = idbRecords.get(key);
                            (req.onsuccess as (() => void) | undefined)?.();
                        });
                        return req;
                    },
                    put: (val: unknown, key: string) => {
                        const req: Record<string, unknown> = {};
                        queueMicrotask(() => {
                            idbRecords.set(key, val);
                            (req.onsuccess as (() => void) | undefined)?.();
                        });
                        return req;
                    },
                }),
            })),
        };
        vi.stubGlobal('indexedDB', {
            open: vi.fn(() => {
                const req: Record<string, unknown> = {result: mockDb};
                queueMicrotask(() => {
                    (req.onupgradeneeded as (() => void) | undefined)?.();
                    (req.onsuccess as (() => void) | undefined)?.();
                });
                return req;
            }),
        });
        const idbCache = createIdbDecompressedDictionaryCache('test-idb');
        expect(await idbCache.get('missing')).toBeNull();
        const sample = new Uint8Array([1, 2, 3, 4]).buffer;
        await idbCache.put('base.dat.gz', sample);
        const hit = await idbCache.get('base.dat.gz');
        expect(hit).toBe(sample);

        // IDB open error / open throw / transaction error / transaction throw fallbacks
        vi.stubGlobal('indexedDB', {
            open: vi.fn(() => {
                const req: Record<string, unknown> = {};
                queueMicrotask(() => (req.onerror as (() => void) | undefined)?.());
                return req;
            }),
        });
        expect(await createIdbDecompressedDictionaryCache('err-idb').get('k')).toBeNull();

        vi.stubGlobal('indexedDB', {
            open: vi.fn(() => {
                const req: Record<string, unknown> = {};
                queueMicrotask(() => (req.onblocked as (() => void) | undefined)?.());
                return req;
            }),
        });
        expect(await createIdbDecompressedDictionaryCache('blocked-idb').get('k')).toBeNull();
        await createIdbDecompressedDictionaryCache('blocked-delete-idb').delete?.('k');

        vi.stubGlobal('indexedDB', {open: vi.fn(() => { throw new Error('blocked'); })});
        expect(await createIdbDecompressedDictionaryCache('throw-idb').get('k')).toBeNull();

        const badTxDb = {
            objectStoreNames: {contains: () => true},
            createObjectStore: vi.fn(),
            transaction: vi.fn(() => ({
                objectStore: () => ({
                    get: () => { const r: Record<string, unknown> = {}; queueMicrotask(() => (r.onerror as (() => void) | undefined)?.()); return r; },
                    put: () => { const r: Record<string, unknown> = {}; queueMicrotask(() => (r.onerror as (() => void) | undefined)?.()); return r; },
                    delete: () => { const r: Record<string, unknown> = {}; queueMicrotask(() => (r.onerror as (() => void) | undefined)?.()); return r; },
                }),
            })),
        };
        vi.stubGlobal('indexedDB', {
            open: vi.fn(() => {
                const req: Record<string, unknown> = {result: badTxDb};
                queueMicrotask(() => {
                    (req.onupgradeneeded as (() => void) | undefined)?.();
                    (req.onsuccess as (() => void) | undefined)?.();
                });
                return req;
            }),
        });
        const errTxCache = createIdbDecompressedDictionaryCache('err-tx-idb');
        expect(await errTxCache.get('k')).toBeNull();
        await errTxCache.put('k', sample);
        await errTxCache.delete?.('k');

        // Empty 0-byte ArrayBuffer in IDB cache is treated as a miss
        badTxDb.transaction.mockReturnValueOnce({
            objectStore: () => ({
                get: () => { const r: Record<string, unknown> = {result: new ArrayBuffer(0)}; queueMicrotask(() => (r.onsuccess as (() => void) | undefined)?.()); return r; },
                put: () => { const r: Record<string, unknown> = {}; queueMicrotask(() => (r.onsuccess as (() => void) | undefined)?.()); return r; },
                delete: () => { const r: Record<string, unknown> = {}; queueMicrotask(() => (r.onsuccess as (() => void) | undefined)?.()); return r; },
            }),
        });
        expect(await errTxCache.get('empty')).toBeNull();

        // Successful delete()
        badTxDb.transaction.mockReturnValueOnce({
            objectStore: () => ({
                get: () => { const r: Record<string, unknown> = {}; queueMicrotask(() => (r.onsuccess as (() => void) | undefined)?.()); return r; },
                put: () => { const r: Record<string, unknown> = {}; queueMicrotask(() => (r.onsuccess as (() => void) | undefined)?.()); return r; },
                delete: () => { const r: Record<string, unknown> = {}; queueMicrotask(() => (r.onsuccess as (() => void) | undefined)?.()); return r; },
            }),
        });
        await errTxCache.delete?.('ok');

        badTxDb.transaction.mockImplementation(() => { throw new Error('tx-throw'); });
        expect(await errTxCache.get('k')).toBeNull();
        await errTxCache.put('k', sample);
        await errTxCache.delete?.('k');

        // Verify builder uses cache on 2nd load (skips read + decompress for cached files!)
        const readForCache = vi.fn(async (url: string) => {
            if (url.endsWith('unk_pos.dat.gz')) throw new Error('stop-before-trie');
            return new Uint8Array([1, 2, 3, 4]).buffer;
        });
        const builder = createCachedJapaneseBuilder(readForCache, decompressSpy, memCache);
        const err1 = await new Promise<unknown>((resolve) => {
            builder({dicPath: '/dict/'}).build((error) => resolve(error));
        });
        expect(err1).toBeInstanceOf(Error);
        await vi.waitFor(() => expect(store.size).toBeGreaterThan(0));
        const cachedCallsBefore = readForCache.mock.calls.filter(([u]) => !(u as string).endsWith('unk_pos.dat.gz')).length;
        expect(cachedCallsBefore).toBeGreaterThan(0);
        // Second build serves every previously decompressed file straight from cache (0 repeat reads/decompresses)
        await new Promise<unknown>((resolve) => {
            builder({dicPath: '/dict/'}).build((error) => resolve(error));
        });
        const cachedCallsAfter = readForCache.mock.calls.filter(([u]) => !(u as string).endsWith('unk_pos.dat.gz')).length;
        expect(cachedCallsAfter).toBe(cachedCallsBefore);

        // Cache get/put rejections are swallowed cleanly without breaking loadEntry
        const rejectingCache = {
            get: vi.fn(async () => { throw new Error('idb read fail'); }),
            put: vi.fn(async () => { throw new Error('idb quota'); }),
        };
        const rejectingBuilder = createCachedJapaneseBuilder(readForCache, decompressSpy, rejectingCache);
        await new Promise<unknown>((resolve) => {
            rejectingBuilder({dicPath: '/dict/'}).build((error) => resolve(error));
        });
        expect(rejectingCache.get).toHaveBeenCalled();
        expect(rejectingCache.put).toHaveBeenCalled();

        // Stale dictionary-version IDB eviction, onversionchange close, deferred close with pending ops, and retry after error
        const deleteDatabase = vi.fn();
        const closeMock = vi.fn();
        let capturedVersionChange: (() => void) | undefined;
        let finishGet!: () => void;
        const lifecycleDb = {
            objectStoreNames: {contains: () => true},
            createObjectStore: vi.fn(),
            close: closeMock,
            set onversionchange(fn: (() => void) | undefined) { capturedVersionChange = fn; },
            get onversionchange() { return capturedVersionChange; },
            transaction: vi.fn(() => ({
                objectStore: () => ({
                    get: () => {
                        const req: Record<string, unknown> = {};
                        finishGet = () => { req.result = sample; (req.onsuccess as (() => void) | undefined)?.(); };
                        return req;
                    },
                    put: () => {
                        const req: Record<string, unknown> = {};
                        queueMicrotask(() => (req.onsuccess as (() => void) | undefined)?.());
                        return req;
                    },
                }),
            })),
        };
        const databasesSpy = vi.fn(async () => [
            {name: 'fluentread-kuromoji-dat-old'},
            {name: 'fluentread-kuromoji-dat-current'},
            {name: 'unrelated-db'},
            {name: undefined},
        ]);
        const openSpy = vi.fn(() => {
            const req: Record<string, unknown> = {result: lifecycleDb};
            queueMicrotask(() => (req.onsuccess as (() => void) | undefined)?.());
            return req;
        });
        vi.stubGlobal('indexedDB', {open: openSpy, databases: databasesSpy, deleteDatabase});
        const lifecycleCache = createIdbDecompressedDictionaryCache('fluentread-kuromoji-dat-current');
        const pendingGet = lifecycleCache.get('k');
        await new Promise((r) => setTimeout(r, 0));
        // Pending op defers close until the in-flight request resolves
        lifecycleCache.close?.();
        expect(closeMock).not.toHaveBeenCalled();
        finishGet();
        expect(await pendingGet).toBe(sample);
        expect(closeMock).toHaveBeenCalledTimes(1);
        expect(databasesSpy).toHaveBeenCalledOnce();
        expect(deleteDatabase).toHaveBeenCalledExactlyOnceWith('fluentread-kuromoji-dat-old');

        // Reopen succeeds after close; onversionchange closes connection and clears cached promise
        await lifecycleCache.put('k', sample);
        expect(openSpy).toHaveBeenCalledTimes(2);
        capturedVersionChange?.();
        expect(closeMock).toHaveBeenCalledTimes(2);
        // Calling onversionchange again after already closed is a safe no-op
        capturedVersionChange?.();
        expect(closeMock).toHaveBeenCalledTimes(2);
        // Immediate close when idle and databases() rejection safety
        databasesSpy.mockRejectedValueOnce(new Error('databases blocked'));
        const rejectingDbListCache = createIdbDecompressedDictionaryCache('fluentread-kuromoji-dat-current');
        await rejectingDbListCache.put('k', sample);
        rejectingDbListCache.close?.();
        expect(closeMock).toHaveBeenCalledTimes(3);
    });
});
