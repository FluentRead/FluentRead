import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ortMockState = vi.hoisted(() => ({
  env: { wasm: {} as Record<string, unknown> },
  createCalls: [] as Array<{ modelBytes: Uint8Array; options?: Record<string, unknown> }>,
  createdTensors: [] as Array<{
    type: string;
    data: Float32Array | BigInt64Array;
    dims: readonly number[];
    dispose: ReturnType<typeof vi.fn>;
  }>,
  createSessionImpl: null as null | ((
    modelBytes: Uint8Array,
    options?: Record<string, unknown>,
  ) => Promise<{
    run(feeds: Record<string, unknown>): Promise<Record<string, unknown>>;
    release?(): Promise<void> | void;
  }>),
}));

vi.mock('onnxruntime-web', () => {
  class MockTensor {
    readonly type: string;
    readonly data: Float32Array | BigInt64Array;
    readonly dims: readonly number[];
    readonly dispose = vi.fn();

    constructor(type: string, data: Float32Array | BigInt64Array, dims: readonly number[]) {
      this.type = type;
      this.data = data;
      this.dims = dims;
      ortMockState.createdTensors.push(this);
    }
  }

  return {
    env: ortMockState.env,
    Tensor: MockTensor,
    InferenceSession: {
      create: async (modelBytes: Uint8Array, options?: Record<string, unknown>) => {
        ortMockState.createCalls.push({ modelBytes, options });
        if (ortMockState.createSessionImpl) {
          return ortMockState.createSessionImpl(modelBytes, options);
        }
        return {
          run: async () => ({
            output: new MockTensor('float32', new Float32Array([0.8]), [1, 1]),
            stateN: new MockTensor('float32', new Float32Array(256), [2, 1, 128]),
          }),
          release: vi.fn(async () => undefined),
        };
      },
    },
  };
});

import {
  SILERO_VAD_CONTEXT_SAMPLES,
  SILERO_VAD_INPUT_SAMPLES,
  SILERO_VAD_MODEL_FILE,
  SILERO_VAD_MODEL_ID,
  SILERO_VAD_MODEL_REVISION,
  SILERO_VAD_MODEL_URL,
  SILERO_VAD_SAMPLE_RATE,
  SILERO_VAD_STATE_SHAPE,
  SILERO_VAD_WINDOW_SAMPLES,
  acquireSharedSileroVadSession,
  createSileroVadSession,
  disposeSharedSileroVadSession,
  releaseSharedSileroVadSession,
  detectSpeechSegments,
  loadSileroVadModelBytes,
  segmentProbabilitiesToSpeechRanges,
  type SileroVadCachePort,
  type SileroVadFrameProbability,
  type SileroVadOrtLike,
  type SileroVadTensorLike,
} from '@/src/features/video-subtitle/offscreen/sileroVad';
import {
  DEFAULT_BYPASS_RMS_THRESHOLD,
  DEFAULT_MAX_PACKED_WINDOW_MS,
  DEFAULT_MIN_SILENCE_GAP_MS,
  DEFAULT_SPEECH_PAD_MS,
  DEFAULT_SPEECH_PACK_SAMPLE_RATE,
  packSpeechAudioWindows,
  remapPackedCues,
  remapPackedTimestampMs,
  type SpeechSpliceMap,
} from '@/src/features/video-subtitle/offscreen/speechPacker';

interface TrackedTensor extends SileroVadTensorLike {
  readonly type: 'float32' | 'int64';
  readonly data: Float32Array | BigInt64Array;
  readonly dims: readonly number[];
  readonly dispose: ReturnType<typeof vi.fn<() => void>>;
}

function createFakeOrt(
  runImpl: (
    feeds: Record<string, SileroVadTensorLike>,
    createTensor: (type: 'float32' | 'int64', data: Float32Array | BigInt64Array, dims: readonly number[]) => TrackedTensor,
    callIndex: number,
  ) => Promise<Record<string, SileroVadTensorLike>>,
  options: { withRelease?: boolean; onRelease?: () => Promise<void> | void } = {},
) {
  const tensors: TrackedTensor[] = [];
  const createTensor = (
    type: 'float32' | 'int64',
    data: Float32Array | BigInt64Array,
    dims: readonly number[],
  ): TrackedTensor => {
    const tensor: TrackedTensor = {
      type,
      data,
      dims,
      dispose: vi.fn<() => void>(),
    };
    tensors.push(tensor);
    return tensor;
  };
  let callIndex = 0;
  const recordedFeeds: Array<Record<string, SileroVadTensorLike>> = [];
  const release = options.withRelease === false
    ? undefined
    : vi.fn(async () => {
      await options.onRelease?.();
    });

  const ort: SileroVadOrtLike = {
    env: { wasm: {} },
    Tensor: class FakeTensor {
      readonly type: 'float32' | 'int64';
      readonly data: Float32Array | BigInt64Array;
      readonly dims: readonly number[];
      readonly dispose: ReturnType<typeof vi.fn<() => void>>;

      constructor(type: 'float32' | 'int64', data: Float32Array | BigInt64Array, dims: readonly number[]) {
        const created = createTensor(type, data, dims);
        this.type = created.type;
        this.data = created.data;
        this.dims = created.dims;
        this.dispose = created.dispose;
        tensors[tensors.length - 1] = this;
      }
    },
    InferenceSession: {
      create: vi.fn(async () => ({
        run: async (feeds: Record<string, SileroVadTensorLike>) => {
          recordedFeeds.push(feeds);
          return runImpl(feeds, createTensor, callIndex++);
        },
        ...(release ? { release } : {}),
      })),
    },
  };

  return { ort, tensors, recordedFeeds, release, createTensor };
}

function makeMemoryCache(): SileroVadCachePort & { store: Map<string, Uint8Array> } {
  const store = new Map<string, Uint8Array>();
  return {
    store,
    match: vi.fn(async (key: string) => {
      const bytes = store.get(key);
      return bytes ? new Response(bytes.slice(), { status: 200 }) : undefined;
    }),
    put: vi.fn(async (key: string, response: Response) => {
      store.set(key, new Uint8Array(await response.arrayBuffer()));
    }),
  };
}

function makeFrames(probabilities: readonly number[], frameMs = 32): SileroVadFrameProbability[] {
  return probabilities.map((probability, index) => ({
    startMs: index * frameMs,
    endMs: (index + 1) * frameMs,
    probability,
  }));
}

function makeRampPcm(length: number, startValue = 0): Float32Array {
  const pcm = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    pcm[i] = startValue + i;
  }
  return pcm;
}

describe('sileroVad constants and model loader', () => {
  beforeEach(() => {
    ortMockState.env.wasm = {};
    ortMockState.createCalls.length = 0;
    ortMockState.createdTensors.length = 0;
    ortMockState.createSessionImpl = null;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('exports the exact Silero VAD v5 FP32 contract constants', () => {
    expect(SILERO_VAD_MODEL_ID).toBe('onnx-community/silero-vad');
    expect(SILERO_VAD_MODEL_FILE).toBe('onnx/model.onnx');
    expect(SILERO_VAD_MODEL_REVISION).toBe('main');
    expect(SILERO_VAD_MODEL_URL).toBe('https://huggingface.co/onnx-community/silero-vad/resolve/main/onnx/model.onnx');
    expect(SILERO_VAD_SAMPLE_RATE).toBe(16_000);
    expect(SILERO_VAD_WINDOW_SAMPLES).toBe(512);
    expect(SILERO_VAD_CONTEXT_SAMPLES).toBe(64);
    expect(SILERO_VAD_INPUT_SAMPLES).toBe(576);
    expect(SILERO_VAD_STATE_SHAPE).toEqual([2, 1, 128]);
  });

  it('returns cached FP32 bytes immediately without calling fetch', async () => {
    const cache = makeMemoryCache();
    cache.store.set(SILERO_VAD_MODEL_URL, new Uint8Array([1, 2, 3, 4]));
    const fetchSpy = vi.fn();

    const bytes = await loadSileroVadModelBytes({ cache, fetch: fetchSpy });

    expect(Array.from(bytes)).toEqual([1, 2, 3, 4]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(cache.put).not.toHaveBeenCalled();
  });

  it('re-downloads and caches bytes when cache entry is empty, falling back across mirrors on failure', async () => {
    const cache = makeMemoryCache();
    cache.store.set(SILERO_VAD_MODEL_URL, new Uint8Array(0));
    const fetchSpy = vi.fn()
      .mockResolvedValueOnce(new Response('fail', { status: 503 }))
      .mockResolvedValueOnce(new Response(new Uint8Array([9, 8, 7]), {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream' },
      }));

    const bytes = await loadSileroVadModelBytes({
      cache,
      fetch: fetchSpy,
      preference: 'official',
    });

    expect(Array.from(bytes)).toEqual([9, 8, 7]);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(SILERO_VAD_MODEL_URL);
    expect(fetchSpy.mock.calls[1]?.[0]).toBe('https://hf-mirror.com/onnx-community/silero-vad/resolve/main/onnx/model.onnx');
    expect(Array.from(cache.store.get(SILERO_VAD_MODEL_URL) ?? [])).toEqual([9, 8, 7]);
  });

  it('rejects HTML, empty, and oversized responses during injected-fetch downloads', async () => {
    const htmlFetch = vi.fn()
      .mockResolvedValueOnce(new Response('<html>oops</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }))
      .mockResolvedValueOnce(new Response(new Uint8Array(0), { status: 200 }));
    await expect(loadSileroVadModelBytes({ cache: null, fetch: htmlFetch })).rejects.toThrow('empty payload');

    const nullHeaderFetch = vi.fn().mockImplementation(
      async () => new Response(new Uint8Array(17 * 1024 * 1024), { status: 200 }),
    );
    await expect(loadSileroVadModelBytes({ cache: null, fetch: nullHeaderFetch })).rejects.toThrow('maximum allowed size');

    const noContentTypeFetch = vi.fn().mockImplementation(async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      arrayBuffer: async () => new Uint8Array([5, 6]).buffer,
    }) as unknown as Response);
    expect(Array.from(await loadSileroVadModelBytes({ cache: null, fetch: noContentTypeFetch }))).toEqual([5, 6]);
  });

  it('aborts immediately when signal is aborted before or during download', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(loadSileroVadModelBytes({ signal: preAborted.signal })).rejects.toMatchObject({ name: 'AbortError' });

    const duringFetch = new AbortController();
    const fetchSpy = vi.fn().mockImplementation(async () => {
      duringFetch.abort();
      throw new Error('network cancelled');
    });
    await expect(loadSileroVadModelBytes({ cache: null, fetch: fetchSpy, signal: duringFetch.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });

    const abortErrorFetch = vi.fn().mockRejectedValue(new DOMException('aborted', 'AbortError'));
    await expect(loadSileroVadModelBytes({ cache: null, fetch: abortErrorFetch }))
      .rejects.toMatchObject({ name: 'AbortError' });
  });

  it('uses createVideoAiModelCache localCache and withModelDownload when dependencies are omitted', async () => {
    const stored = new Map<string, Uint8Array>();
    const localCache = {
      match: vi.fn(async () => undefined),
      put: vi.fn(async (url: string, response: Response) => {
        stored.set(url, new Uint8Array(await response.arrayBuffer()));
      }),
    };
    vi.stubGlobal('caches', { open: vi.fn(async () => localCache) });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(new Uint8Array([11, 22, 33]), {
      status: 200,
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '3' },
    })));

    const bytes = await loadSileroVadModelBytes();
    expect(Array.from(bytes)).toEqual([11, 22, 33]);
    expect(Array.from(stored.get(SILERO_VAD_MODEL_URL) ?? [])).toEqual([11, 22, 33]);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(new Uint8Array(0), {
      status: 200,
      headers: { 'Content-Type': 'application/octet-stream' },
    })));
    await expect(loadSileroVadModelBytes({ cache: null, preference: 'official' })).rejects.toThrow('empty payload');
  });
});

describe('createSileroVadSession', () => {
  beforeEach(() => {
    ortMockState.env.wasm = {};
    ortMockState.createCalls.length = 0;
    ortMockState.createdTensors.length = 0;
    ortMockState.createSessionImpl = null;
    vi.stubGlobal('chrome', {
      runtime: {
        getURL: (path: string) => `chrome-extension://fluentread-test${path.startsWith('/') ? path : `/${path}`}`,
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('streams 64-sample context, updates [2,1,128] state, passes scalar int64 sr, handles arbitrary chunks/flush/reset, and disposes every tensor', async () => {
    const seenInputs: Float32Array[] = [];
    const seenStates: Float32Array[] = [];
    const seenSr: Array<{ data: bigint[]; dims: readonly number[] }> = [];
    const probs = [0.125, 0.75, 0.875, 0.25, 0.625];

    const fake = createFakeOrt(async (feeds, createTensor, callIndex) => {
      const input = feeds.input as TrackedTensor;
      const state = feeds.state as TrackedTensor;
      const sr = feeds.sr as TrackedTensor;
      expect(input.dims).toEqual([1, SILERO_VAD_INPUT_SAMPLES]);
      expect(state.dims).toEqual([...SILERO_VAD_STATE_SHAPE]);
      expect(sr.type).toBe('int64');
      seenInputs.push((input.data as Float32Array).slice());
      seenStates.push((state.data as Float32Array).slice());
      seenSr.push({ data: Array.from(sr.data as BigInt64Array), dims: sr.dims });

      const nextState = new Float32Array(256).fill(callIndex + 1);
      return {
        output: createTensor('float32', new Float32Array([probs[callIndex] ?? 0]), [1, 1]),
        stateN: createTensor('float32', nextState, [2, 1, 128]),
      };
    });

    const session = await createSileroVadSession({
      ort: fake.ort,
      modelBytes: new Uint8Array([1]),
      resolveWasmPaths: () => ({ mjs: '/ort.mjs', wasm: '/ort.wasm' }),
    });

    // Chunks of 200 + 824 (= 1024 = 2 full frames) + 100 remainder -> flush produces 3rd frame.
    const c1 = makeRampPcm(200, 0);
    const c2 = makeRampPcm(824, 200);
    const c3 = makeRampPcm(100, 1024);

    expect(await session.processChunk(c1)).toEqual([]);
    const f12 = await session.processChunk(c2);
    expect(f12).toEqual([
      { startMs: 0, endMs: 32, probability: probs[0] },
      { startMs: 32, endMs: 64, probability: probs[1] },
    ]);
    expect(await session.processChunk(c3)).toEqual([]);
    const f3 = await session.flush();
    expect(f3).toEqual([
      { startMs: 64, endMs: (1124 / 16_000) * 1000, probability: probs[2] },
    ]);
    expect(await session.flush()).toEqual([]);

    // Frame 0 context is zeros; frame 1 context is tail 64 samples of frame 0 [448..511].
    expect(seenInputs[0]!.slice(0, 64)).toEqual(new Float32Array(64));
    expect(seenInputs[0]![64]).toBe(0);
    expect(Array.from(seenInputs[1]!.slice(0, 64))).toEqual(Array.from(makeRampPcm(64, 448)));
    expect(seenInputs[1]![64]).toBe(512);
    // Frame 2 pads trailing zeros after 100 samples.
    expect(seenInputs[2]![64 + 99]).toBe(1123);
    expect(seenInputs[2]![64 + 100]).toBe(0);
    // State updates across frames and sr is scalar [16000n].
    expect(seenStates[0]![0]).toBe(0);
    expect(seenStates[1]![0]).toBe(1);
    expect(seenStates[2]![0]).toBe(2);
    expect(seenSr[0]).toEqual({ data: [16000n], dims: [] });
    expect(fake.ort.env.wasm.numThreads).toBe(1);
    expect(fake.ort.env.wasm.proxy).toBe(false);

    // Reset clears context, state, pending samples, and processedSamples.
    session.reset();
    const afterReset = await session.processChunk(makeRampPcm(512, 5000));
    expect(afterReset).toEqual([{ startMs: 0, endMs: 32, probability: probs[3] }]);
    expect(seenInputs[3]!.slice(0, 64)).toEqual(new Float32Array(64));
    expect(seenStates[3]![0]).toBe(0);

    // Reset when state tensor is already cleared (no-op state disposal branch).
    session.reset();
    session.reset();

    await session.dispose();
    await session.dispose(); // idempotent

    expect(fake.release).toHaveBeenCalledTimes(1);
    for (const tensor of fake.tensors) {
      expect(tensor.dispose).toHaveBeenCalledTimes(1);
    }

    await expect(session.processChunk(new Float32Array(10))).rejects.toThrow('disposed');
    await expect(session.flush()).rejects.toThrow('disposed');
  });

  it('uses dynamic onnxruntime-web import, default WASM path resolver, and custom createSession cleanly', async () => {
    const release = vi.fn(async () => undefined);
    ortMockState.createSessionImpl = async () => ({
      run: async () => ({
        output: { data: new Float32Array([0.9]), dims: [1, 1], dispose: vi.fn() },
        stateN: { data: new Float32Array(256), dims: [2, 1, 128], dispose: vi.fn() },
      }),
      release,
    });

    const defaultSession = await createSileroVadSession({ modelBytes: new Uint8Array([42]) });
    expect(ortMockState.env.wasm.numThreads).toBe(1);
    expect(ortMockState.env.wasm.wasmPaths).toEqual(expect.objectContaining({
      mjs: expect.stringContaining('fluent-read-ai/ort-wasm-simd-threaded.'),
      wasm: expect.stringContaining('fluent-read-ai/ort-wasm-simd-threaded.'),
    }));
    expect(await defaultSession.processChunk(new Float32Array(512))).toHaveLength(1);
    await defaultSession.dispose();
    expect(release).toHaveBeenCalledTimes(1);

    const customCreate = vi.fn(async () => ({
      run: async (feeds: Record<string, SileroVadTensorLike>) => ({
        output: { data: new Float32Array([0.3]), dims: [1, 1] },
        // Return same state tensor reference in-place (must not double-dispose on commit).
        stateN: feeds.state!,
      }),
    }));
    const customSession = await createSileroVadSession({
      modelBytes: new Uint8Array([1]),
      createSession: customCreate,
    });
    expect(customCreate).toHaveBeenCalledTimes(1);
    expect(await customSession.processChunk(new Float32Array(512))).toHaveLength(1);
    await customSession.dispose();
  });

  it('disposes tensors on inference errors, missing outputs, non-finite probabilities, and post-create abort', async () => {
    const abortController = new AbortController();
    const postCreateRelease = vi.fn(async () => undefined);
    await expect(createSileroVadSession({
      modelBytes: new Uint8Array([1]),
      signal: abortController.signal,
      createSession: async () => {
        abortController.abort();
        return {
          run: async () => ({}),
          release: postCreateRelease,
        };
      },
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(postCreateRelease).toHaveBeenCalledTimes(1);

    // Case 1: missing output tensor while stateN is present (must dispose input & stateN, keep prevState until dispose).
    const missingFake = createFakeOrt(async (_feeds, createTensor) => ({
      stateN: createTensor('float32', new Float32Array(256), [2, 1, 128]),
    }));
    const missingSession = await createSileroVadSession({ ort: missingFake.ort, modelBytes: new Uint8Array([1]) });
    await expect(missingSession.processChunk(new Float32Array(512))).rejects.toThrow('missing output or stateN');
    await missingSession.dispose();
    for (const tensor of missingFake.tensors) {
      expect(tensor.dispose).toHaveBeenCalledTimes(1);
    }

    // Case 2: non-finite probability with same state reference returned.
    const nanFake = createFakeOrt(async (feeds, createTensor) => ({
      output: createTensor('float32', new Float32Array([Number.NaN]), [1, 1]),
      stateN: feeds.state!,
    }));
    const nanSession = await createSileroVadSession({ ort: nanFake.ort, modelBytes: new Uint8Array([1]) });
    await expect(nanSession.processChunk(new Float32Array(512))).rejects.toThrow('non-finite probability');
    await nanSession.dispose();
    for (const tensor of nanFake.tensors) {
      expect(tensor.dispose).toHaveBeenCalledTimes(1);
    }

    // Case 3: session.run rejects directly; input disposed and state/sr disposed on session.dispose.
    const throwFake = createFakeOrt(async () => {
      throw new Error('wasm trap');
    }, { withRelease: false });
    const throwSession = await createSileroVadSession({ ort: throwFake.ort, modelBytes: new Uint8Array([1]) });
    await expect(throwSession.processChunk(new Float32Array(512))).rejects.toThrow('wasm trap');
    await throwSession.dispose();
    for (const tensor of throwFake.tensors) {
      expect(tensor.dispose).toHaveBeenCalledTimes(1);
    }

    // Case 3b: disposed while session.run is in-flight -> does not commit nextStateTensor, disposes output/stateN/input
    let resolveInFlight!: (v: Record<string, SileroVadTensorLike>) => void;
    const inFlightFake = createFakeOrt(() => new Promise((resolve) => { resolveInFlight = resolve; }));
    const inFlightSession = await createSileroVadSession({ ort: inFlightFake.ort, modelBytes: new Uint8Array([1]) });
    const chunkPromise = inFlightSession.processChunk(new Float32Array(1024));
    const disposePromise = inFlightSession.dispose();
    const outTensor = { data: new Float32Array([0.8]), dims: [1, 1], dispose: vi.fn() };
    const stateSize = SILERO_VAD_STATE_SHAPE.reduce<number>((a, b) => a * b, 1);
    const nextState = { data: new Float32Array(stateSize), dims: [...SILERO_VAD_STATE_SHAPE], dispose: vi.fn() };
    resolveInFlight({ output: outTensor, stateN: nextState });
    await expect(chunkPromise).rejects.toThrow('Silero VAD session is disposed');
    await disposePromise;
    expect(outTensor.dispose).toHaveBeenCalledTimes(1);
    expect(nextState.dispose).toHaveBeenCalledTimes(1);

    // Case 4: session without dispose() on tensors still succeeds cleanly.
    const noDisposeSession = await createSileroVadSession({
      modelBytes: new Uint8Array([1]),
      ort: {
        env: { wasm: {} },
        Tensor: class BareTensor {
          constructor(_t: 'float32' | 'int64', public data: Float32Array | BigInt64Array, public dims: readonly number[]) {}
        },
        InferenceSession: {
          create: async () => ({
            run: async () => ({
              output: { data: new Float32Array([0.6]), dims: [1, 1] },
              stateN: { data: new Float32Array(256), dims: [2, 1, 128] },
            }),
          }),
        },
      },
    });
    expect(await noDisposeSession.processChunk(new Float32Array(512))).toHaveLength(1);
    noDisposeSession.reset();
    await noDisposeSession.dispose();

    // Case 5: loader called through createSileroVadSession when modelBytes omitted.
    const cache = makeMemoryCache();
    cache.store.set(SILERO_VAD_MODEL_URL, new Uint8Array([7]));
    const loadedFake = createFakeOrt(async (_feeds, createTensor) => ({
      output: createTensor('float32', new Float32Array([0.2]), [1, 1]),
      stateN: createTensor('float32', new Float32Array(256), [2, 1, 128]),
    }));
    const loadedSession = await createSileroVadSession({ ort: loadedFake.ort, cache });
    await loadedSession.dispose();
  });
});

describe('segmentProbabilitiesToSpeechRanges and detectSpeechSegments', () => {
  it('applies dual-threshold hysteresis, minSpeechMs, minSilenceMs, and EOF closing', () => {
    expect(segmentProbabilitiesToSpeechRanges([])).toEqual([]);

    // 100ms frame granularity for crisp arithmetic.
    // Speech starts at 100ms (0.7), stays alive through hysteresis band (0.4), brief low dip (0.2) reset by 0.4,
    // then 500ms below 0.35 closes at 600ms (duration 500ms >= 250ms).
    const hysteresisFrames = makeFrames([
      0.1, // 0-100
      0.7, // 100-200 trigger
      0.4, // 200-300 hysteresis keep-alive
      0.2, // 300-400 silence start
      0.4, // 400-500 resets silence timer
      0.6, // 500-600
      0.2, // 600-700 silence start
      0.1, // 700-800
      0.1, // 800-900
      0.1, // 900-1000
      0.1, // 1000-1100 -> 500ms silence reached
    ], 100);
    expect(segmentProbabilitiesToSpeechRanges(hysteresisFrames)).toEqual([
      { startMs: 100, endMs: 600 },
    ]);

    // Short spike (< 250ms) discarded after minSilenceMs.
    const spikeFrames = makeFrames([0.8, 0.8, 0.1, 0.1, 0.1, 0.1, 0.1], 100);
    expect(segmentProbabilitiesToSpeechRanges(spikeFrames)).toEqual([]);

    // Triggered at EOF without trailing silence -> closes at last frame endMs.
    expect(segmentProbabilitiesToSpeechRanges(makeFrames([0.8, 0.8, 0.8], 100))).toEqual([
      { startMs: 0, endMs: 300 },
    ]);

    // Triggered at EOF with short trailing silence -> closes at silenceStartMs (discarded if < minSpeechMs).
    expect(segmentProbabilitiesToSpeechRanges(makeFrames([0.8, 0.8, 0.1, 0.1], 100))).toEqual([]);
    expect(segmentProbabilitiesToSpeechRanges(makeFrames([0.8, 0.8, 0.8, 0.1], 100))).toEqual([
      { startMs: 0, endMs: 300 },
    ]);
  });

  it('runs end-to-end detection, handles empty PCM, falls back safely on error, and never swallows aborts', async () => {
    expect(await detectSpeechSegments(new Float32Array(0))).toEqual({
      segments: [],
      frames: [],
      fallback: false,
    });

    // 10 frames of 512 samples + 100 samples tail = 326.25ms, all probability 0.8.
    const fake = createFakeOrt(async (_feeds, createTensor) => ({
      output: createTensor('float32', new Float32Array([0.8]), [1, 1]),
      stateN: createTensor('float32', new Float32Array(256), [2, 1, 128]),
    }));
    const ok = await detectSpeechSegments(new Float32Array(512 * 10 + 100).fill(0.1), {
      ort: fake.ort,
      modelBytes: new Uint8Array([1]),
      resolveWasmPaths: () => ({ mjs: '/ort.mjs', wasm: '/ort.wasm' }),
    });
    expect(ok.fallback).toBe(false);
    expect(ok.frames).toHaveLength(11);
    expect(ok.segments).toEqual([{ startMs: 0, endMs: ((512 * 10 + 100) / 16_000) * 1000 }]);
    expect(fake.release).toHaveBeenCalledTimes(1);

    // Non-abort Error falls back to full pass-through.
    const errFallback = await detectSpeechSegments(new Float32Array(16_000), {
      modelBytes: new Uint8Array([1]),
      ort: fake.ort,
      createSession: async () => {
        throw new Error('corrupt onnx');
      },
    });
    expect(errFallback).toEqual({
      segments: [{ startMs: 0, endMs: 1000 }],
      frames: [],
      fallback: true,
      reason: 'corrupt onnx',
    });

    // Non-Error thrown value falls back with stringified reason.
    const stringFallback = await detectSpeechSegments(new Float32Array(8_000), {
      modelBytes: new Uint8Array([1]),
      ort: fake.ort,
      createSession: async () => {
        throw 'boom';
      },
    });
    expect(stringFallback).toEqual({
      segments: [{ startMs: 0, endMs: 500 }],
      frames: [],
      fallback: true,
      reason: 'boom',
    });

    // Abort during inference rethrows AbortError and still disposes session.
    const ac = new AbortController();
    const abortFake = createFakeOrt(async (_feeds, createTensor) => {
      ac.abort();
      return {
        output: createTensor('float32', new Float32Array([0.8]), [1, 1]),
        stateN: createTensor('float32', new Float32Array(256), [2, 1, 128]),
      };
    });
    await expect(detectSpeechSegments(new Float32Array(1024), {
      ort: abortFake.ort,
      modelBytes: new Uint8Array([1]),
      resolveWasmPaths: () => ({ mjs: '/ort.mjs', wasm: '/ort.wasm' }),
      signal: ac.signal,
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(abortFake.release).toHaveBeenCalledTimes(1);
  });
});

describe('speechPacker', () => {
  it('exports default constants', () => {
    expect(DEFAULT_SPEECH_PACK_SAMPLE_RATE).toBe(16_000);
    expect(DEFAULT_MIN_SILENCE_GAP_MS).toBe(3_000);
    expect(DEFAULT_SPEECH_PAD_MS).toBe(400);
    expect(DEFAULT_MAX_PACKED_WINDOW_MS).toBe(29_000);
    expect(DEFAULT_BYPASS_RMS_THRESHOLD).toBe(0.005);
  });

  it('handles empty PCM, silent zero-speech filtering, and sung-vocals/music RMS bypass', () => {
    expect(packSpeechAudioWindows(new Float32Array(0), [])).toEqual([]);

    // Silent 2s PCM with no speech -> []
    const silent = new Float32Array(32_000).fill(0.001);
    expect(packSpeechAudioWindows(silent, [])).toEqual([]);

    // Non-silent 2s PCM (RMS = 0.05 >= 0.005) with only invalid/empty ranges -> bypassed unmodified.
    const vocals = new Float32Array(32_000).fill(0.05);
    vocals[123] = 0.123;
    const bypassed = packSpeechAudioWindows(
      vocals,
      [{ startMs: 500, endMs: 500 }, { startMs: 900, endMs: 200 }],
      { sourceOffsetMs: 5_000 },
    );
    expect(bypassed).toHaveLength(1);
    expect(bypassed[0]!.bypassed).toBe(true);
    expect(bypassed[0]!.strippedSilenceMs).toBe(0);
    expect(bypassed[0]!.sourceStartMs).toBe(5_000);
    expect(bypassed[0]!.sourceEndMs).toBe(7_000);
    expect(bypassed[0]!.pcm[123]).toBeCloseTo(0.123, 5);
    expect(bypassed[0]!.spliceMap).toEqual({
      pieces: [{
        packedStartMs: 0,
        packedEndMs: 2_000,
        sourceStartMs: 5_000,
        sourceEndMs: 7_000,
      }],
      packedDurationMs: 2_000,
      sourceStartMs: 5_000,
      sourceEndMs: 7_000,
      bypassed: true,
    });
  });

  it('pads, clamps, sorts, merges short pauses/nested ranges, strips long silence, and packs windows', () => {
    // 20s PCM where sample value encodes its millisecond position.
    const pcm = new Float32Array(20 * 16_000);
    for (let i = 0; i < pcm.length; i += 1) pcm[i] = i / 16;

    // Unsorted ranges with tie on startMs, a nested range, a <3000ms gap that merges, and a >3000ms gap that strips.
    const windows = packSpeechAudioWindows(pcm, [
      { startMs: 12_000, endMs: 14_000 },
      { startMs: 1_000, endMs: 2_000 },
      { startMs: 200, endMs: 1_500 },
      { startMs: 200, endMs: 800 }, // nested same-start range
      { startMs: 500, endMs: 900 }, // strictly nested range (next.endMs <= current.endMs)
      { startMs: 4_500, endMs: 6_000 }, // padded 4100..6400 vs 2400 -> gap 1700ms < 3000ms -> merges!
      { startMs: 25_000, endMs: 26_000 }, // clamped outside sourceDurationMs -> dropped
    ], { sourceOffsetMs: 10_000 });

    expect(windows).toHaveLength(1);
    const w = windows[0]!;
    // Merged span 1: [0, 6400]; merged span 2: [11600, 14400] (gap 5200ms >= 3000ms).
    expect(w.bypassed).toBe(false);
    expect(w.sourceStartMs).toBe(10_000);
    expect(w.sourceEndMs).toBe(24_400);
    expect(w.spliceMap.pieces).toEqual([
      { packedStartMs: 0, packedEndMs: 6_400, sourceStartMs: 10_000, sourceEndMs: 16_400 },
      { packedStartMs: 6_400, packedEndMs: 9_200, sourceStartMs: 21_600, sourceEndMs: 24_400 },
    ]);
    expect(w.strippedSilenceMs).toBe(5_200);
    expect(w.pcm[0]).toBe(0);
    expect(w.pcm[6_400 * 16]).toBe(11_600);
    expect(w.segments).toEqual([
      { startMs: 0, endMs: 6_400 },
      { startMs: 6_400, endMs: 9_200 },
    ]);
  });

  it('splits oversized speech spans and flushes packed windows at maxWindowMs boundaries without losing samples', () => {
    const pcm = makeRampPcm(40 * 16_000);
    const windows = packSpeechAudioWindows(pcm, [
      { startMs: 0, endMs: 20_000 }, // split into 14s + 6s for Non-AR maxWindowMs=14_000
      { startMs: 30_000, endMs: 40_000 }, // 10s > remaining 8s -> flushes 6s window, emits 10s window
    ], { padMs: 0, maxWindowMs: 14_000 });

    expect(windows.map(w => w.spliceMap.packedDurationMs)).toEqual([14_000, 6_000, 10_000]);
    const totalSamples = windows.reduce((sum, w) => sum + w.pcm.length, 0);
    expect(totalSamples).toBe((20_000 + 10_000) * 16);
    expect(windows[1]!.pcm[0]).toBe(14_000 * 16);
    expect(windows[2]!.pcm[0]).toBe(30_000 * 16);
  });

  it('remaps packed timestamps piecewise-linearly and handles bounds/gaps/empty/zero-span', () => {
    const map: SpeechSpliceMap = {
      pieces: [
        { packedStartMs: 0, packedEndMs: 4_000, sourceStartMs: 1_000, sourceEndMs: 5_000 },
        { packedStartMs: 4_000, packedEndMs: 4_000, sourceStartMs: 8_000, sourceEndMs: 8_000 },
        { packedStartMs: 5_000, packedEndMs: 9_000, sourceStartMs: 12_000, sourceEndMs: 16_000 },
      ],
      packedDurationMs: 9_000,
      sourceStartMs: 1_000,
      sourceEndMs: 16_000,
    };

    expect(remapPackedTimestampMs(-100, map)).toBe(1_000);
    expect(remapPackedTimestampMs(2_000, map)).toBe(3_000);
    expect(remapPackedTimestampMs(4_000, map)).toBe(5_000);
    expect(remapPackedTimestampMs(4_500, map)).toBe(8_000); // falls in gap [4000, 5000)
    expect(remapPackedTimestampMs(6_000, map)).toBe(13_000);
    expect(remapPackedTimestampMs(20_000, map)).toBe(16_000);
    expect(remapPackedTimestampMs(Number.NaN, map)).toBe(16_000);

    const zeroSpanMap: SpeechSpliceMap = {
      pieces: [
        { packedStartMs: 0, packedEndMs: 0, sourceStartMs: 500, sourceEndMs: 500 },
        { packedStartMs: 1_000, packedEndMs: 2_000, sourceStartMs: 3_000, sourceEndMs: 4_000 },
      ],
      packedDurationMs: 2_000,
      sourceStartMs: 500,
      sourceEndMs: 4_000,
    };
    expect(remapPackedTimestampMs(0, zeroSpanMap)).toBe(500);
    // Exact zero-span interior call via remapPackedCues.
    const emptyMap: SpeechSpliceMap = { pieces: [], packedDurationMs: 0, sourceStartMs: 999, sourceEndMs: 999 };
    expect(remapPackedTimestampMs(100, emptyMap)).toBe(999);
    expect(remapPackedCues([{ startMs: 0, endMs: 100, text: 'x' }], emptyMap)).toEqual([]);
  });

  it('remaps single-piece cues and splits cross-boundary cues cleanly with words or proportional text', () => {
    const spliceMap: SpeechSpliceMap = {
      pieces: [
        { packedStartMs: 0, packedEndMs: 4_000, sourceStartMs: 0, sourceEndMs: 4_000 },
        { packedStartMs: 4_000, packedEndMs: 8_000, sourceStartMs: 12_000, sourceEndMs: 16_000 },
        { packedStartMs: 8_000, packedEndMs: 12_000, sourceStartMs: 24_000, sourceEndMs: 28_000 },
      ],
      packedDurationMs: 12_000,
      sourceStartMs: 0,
      sourceEndMs: 28_000,
    };

    const result = remapPackedCues([
      // Invalid & out-of-bounds cues skipped.
      { startMs: 500, endMs: 500, text: 'empty' },
      { startMs: 13_000, endMs: 14_000, text: 'outside' },
      // Single-piece cue without words.
      { startMs: 1_000, endMs: 2_000, text: 'single' },
      // Single-piece cue with words.
      {
        startMs: 5_000,
        endMs: 6_000,
        text: 'hello there',
        words: [
          { text: 'hello', startMs: 5_000, endMs: 5_400 },
          { text: 'there', startMs: 5_500, endMs: 6_000 },
        ],
      },
      // Cross-boundary cue WITH words spanning all 3 pieces, with middle bucket empty!
      {
        startMs: 3_000,
        endMs: 9_000,
        text: 'one two',
        words: [
          { text: 'one', startMs: -100, endMs: 3_500 }, // midpoint < piece 1? No, 1700 inside piece 0
          { text: 'two', startMs: 8_100, endMs: 15_000 }, // midpoint 11550 inside piece 2 (clamped to 12000)
        ],
      },
      // Cross-boundary CJK cue WITH words (no spaces).
      {
        startMs: 3_500,
        endMs: 4_500,
        text: '你好世界',
        words: [
          { text: '你好', startMs: 3_500, endMs: 3_900 },
          { text: '世界', startMs: 4_100, endMs: 4_500 },
        ],
      },
      // Cross-boundary English cue WITHOUT words -> proportional word split.
      { startMs: 2_000, endMs: 6_000, text: 'alpha beta gamma delta' },
      // Cross-boundary CJK cue WITHOUT words -> proportional code-point split.
      { startMs: 3_000, endMs: 7_000, text: '你好世界欢迎光临' },
      // Cross-boundary single Latin word -> assigned to piece with largest overlap (piece 1).
      { startMs: 3_800, endMs: 5_000, text: 'Hello' },
      // Cross-boundary whitespace-only text -> skipped.
      { startMs: 3_000, endMs: 5_000, text: '   ' },
      // Cross-boundary with empty words array falls back to proportional split (largest overlap piece 0).
      { startMs: 2_000, endMs: 4_200, text: 'Solo', words: [] },
    ], spliceMap);

    expect(result).toEqual([
      { startMs: 1_000, endMs: 2_000, text: 'single' },
      {
        startMs: 13_000,
        endMs: 14_000,
        text: 'hello there',
        words: [
          { text: 'hello', startMs: 13_000, endMs: 13_400 },
          { text: 'there', startMs: 13_500, endMs: 14_000 },
        ],
      },
      {
        startMs: 0,
        endMs: 3_500,
        text: 'one',
        words: [{ text: 'one', startMs: 0, endMs: 3_500 }],
      },
      {
        startMs: 24_100,
        endMs: 28_000,
        text: 'two',
        words: [{ text: 'two', startMs: 24_100, endMs: 28_000 }],
      },
      {
        startMs: 3_500,
        endMs: 3_900,
        text: '你好',
        words: [{ text: '你好', startMs: 3_500, endMs: 3_900 }],
      },
      {
        startMs: 12_100,
        endMs: 12_500,
        text: '世界',
        words: [{ text: '世界', startMs: 12_100, endMs: 12_500 }],
      },
      { startMs: 2_000, endMs: 4_000, text: 'alpha beta' },
      { startMs: 12_000, endMs: 14_000, text: 'gamma delta' },
      { startMs: 3_000, endMs: 4_000, text: '你好' },
      { startMs: 12_000, endMs: 15_000, text: '世界欢迎光临' },
      { startMs: 12_000, endMs: 13_000, text: 'Hello' },
      { startMs: 2_000, endMs: 4_000, text: 'Solo' },
    ]);
  });

  it('covers zero-span midpoint picking and out-of-range word midpoint distances', () => {
    const spliceMap: SpeechSpliceMap = {
      pieces: [
        { packedStartMs: 100, packedEndMs: 200, sourceStartMs: 1_100, sourceEndMs: 1_200 },
        { packedStartMs: 300, packedEndMs: 400, sourceStartMs: 2_300, sourceEndMs: 2_400 },
      ],
      packedDurationMs: 400,
      sourceStartMs: 1_100,
      sourceEndMs: 2_400,
    };

    const result = remapPackedCues([{
      startMs: 100,
      endMs: 400,
      text: 'far word',
      words: [
        { text: 'far', startMs: 0, endMs: 20 }, // midpoint < piece 0.packedStartMs
        { text: 'word', startMs: 500, endMs: 600 }, // midpoint > piece 1.packedEndMs
      ],
    }], spliceMap);

    expect(result).toEqual([
      {
        startMs: 1_100,
        endMs: 1_100,
        text: 'far',
        words: [{ text: 'far', startMs: 1_100, endMs: 1_100 }],
      },
      {
        startMs: 2_400,
        endMs: 2_400,
        text: 'word',
        words: [{ text: 'word', startMs: 2_400, endMs: 2_400 }],
      },
    ]);

    const zeroSpanResult = remapPackedCues([{
      startMs: 100,
      endMs: 100,
      text: 'zero',
    }], {
      pieces: [{ packedStartMs: 100, packedEndMs: 100, sourceStartMs: 500, sourceEndMs: 500 }],
      packedDurationMs: 100,
      sourceStartMs: 500,
      sourceEndMs: 500,
    });
    expect(zeroSpanResult).toEqual([]);

    // Non-positive span within remapPackedTimestampMs via midpoint inside a zero-width piece.
    const pointMap: SpeechSpliceMap = {
      pieces: [
        { packedStartMs: 0, packedEndMs: 40, sourceStartMs: 0, sourceEndMs: 40 },
        { packedStartMs: 50, packedEndMs: 50, sourceStartMs: 200, sourceEndMs: 200 },
        { packedStartMs: 60, packedEndMs: 100, sourceStartMs: 500, sourceEndMs: 540 },
      ],
      packedDurationMs: 100,
      sourceStartMs: 0,
      sourceEndMs: 540,
    };
    const crossZero = remapPackedCues([{
      startMs: 0,
      endMs: 100,
      text: 'a b',
      words: [
        { text: 'a', startMs: 50, endMs: 50 },
        { text: 'b', startMs: 60, endMs: 90 },
      ],
    }], pointMap);
    expect(crossZero).toEqual([
      {
        startMs: 200,
        endMs: 200,
        text: 'a',
        words: [{ text: 'a', startMs: 200, endMs: 200 }],
      },
      {
        startMs: 500,
        endMs: 530,
        text: 'b',
        words: [{ text: 'b', startMs: 500, endMs: 530 }],
      },
    ]);
  });

  it('skips LSTM on sustained digital silence and reuses/idle-disposes shared VAD session', async () => {
    vi.useFakeTimers();
    const run = vi.fn(async () => ({
      output: { data: new Float32Array([0.1]), dims: [1, 1], dispose: vi.fn() },
      stateN: { data: new Float32Array(256), dims: [2, 1, 128], dispose: vi.fn() },
    }));
    const release = vi.fn(async () => undefined);
    const ort = {
      env: { wasm: { numThreads: 1 } },
      Tensor: class { constructor(public type: string, public data: any, public dims: readonly number[]) {} dispose = vi.fn(); },
      InferenceSession: { create: vi.fn(async () => ({ run, release })) },
    };
    const sess = await createSileroVadSession({ modelBytes: new Uint8Array([1]), ort: ort as any, createSession: async () => ({ run, release }) });
    const frames = await sess.processChunk(new Float32Array(512 * 6));
    expect(frames).toHaveLength(6);
    expect(run).toHaveBeenCalledTimes(2);
    expect(frames.slice(2).every(f => f.probability === 0)).toBe(true);
    await sess.processChunk(new Float32Array(512).fill(0.2));
    expect(run).toHaveBeenCalledTimes(3);
    await sess.dispose();

    release.mockClear();
    const s1 = await acquireSharedSileroVadSession({ ort: ort as any, modelBytes: new Uint8Array([1]), resolveWasmPaths: () => ({ mjs: '/a', wasm: '/b' }) });
    const s2 = await acquireSharedSileroVadSession({ ort: ort as any, modelBytes: new Uint8Array([1]) });
    expect(s1).toBe(s2);
    releaseSharedSileroVadSession(100);
    expect(release).not.toHaveBeenCalled();
    releaseSharedSileroVadSession(100);
    releaseSharedSileroVadSession(100); // idempotent when users already 0
    await vi.advanceTimersByTimeAsync(100);
    expect(release).toHaveBeenCalledOnce();
    // Acquiring again while idle timer is pending cancels the timer
    await acquireSharedSileroVadSession({ ort: ort as any, modelBytes: new Uint8Array([1]), resolveWasmPaths: () => ({ mjs: '/a', wasm: '/b' }) });
    releaseSharedSileroVadSession(500);
    await acquireSharedSileroVadSession({ ort: ort as any, modelBytes: new Uint8Array([1]), resolveWasmPaths: () => ({ mjs: '/a', wasm: '/b' }) });
    await vi.advanceTimersByTimeAsync(600);
    expect(release).toHaveBeenCalledOnce();
    await disposeSharedSileroVadSession();
    // Cover negative sample amplitude branch in digital-silence check
    const negSess = await createSileroVadSession({ ort: ort as any, modelBytes: new Uint8Array([1]), resolveWasmPaths: () => ({ mjs: '/a', wasm: '/b' }) });
    const negFrames = await negSess.processChunk(new Float32Array(512).fill(-0.2));
    expect(negFrames).toHaveLength(1);
    await negSess.dispose();
    // Cover shared-session branch inside detectSpeechSegments (error disposal + finally release)
    const savedCaches = globalThis.caches;
    const savedFetch = globalThis.fetch;
    try {
      Object.defineProperty(globalThis, 'caches', { configurable: true, value: undefined });
      Object.defineProperty(globalThis, 'fetch', { configurable: true, value: vi.fn(async () => { throw new Error('no net'); }) });
      const fallbackRes = await detectSpeechSegments(new Float32Array(512).fill(0.1));
      expect(fallbackRes.fallback).toBe(true);
    } finally {
      Object.defineProperty(globalThis, 'caches', { configurable: true, value: savedCaches });
      Object.defineProperty(globalThis, 'fetch', { configurable: true, value: savedFetch });
    }
    vi.useRealTimers();
  });

  it('disposes shared Silero VAD session when detectSpeechSegments fails after acquiring it', async () => {
    const savedCaches = globalThis.caches;
    const savedLocation = globalThis.location;
    const run = vi.fn<() => Promise<unknown>>(async () => { throw new Error('shared run boom'); });
    const release = vi.fn(async () => undefined);
    vi.resetModules();
    vi.doMock('onnxruntime-web', () => ({
      env: { wasm: { numThreads: 1 } },
      Tensor: class { constructor(public type: string, public data: Float32Array | BigInt64Array, public dims: readonly number[]) {} dispose = vi.fn(); },
      InferenceSession: { create: vi.fn(async () => ({ run, release })) },
    }));
    vi.doMock('@/src/shared/onnx/wasmBinary', () => ({
      assertOnnxWasmRuntimeSupported: vi.fn(),
      configureOnnxWasmBackend: vi.fn(),
      resolveOnnxWasmAssetPaths: () => ({ mjs: '/a.mjs', wasm: '/a.wasm' }),
    }));
    Object.defineProperty(globalThis, 'location', { configurable: true, value: { href: 'https://example.com/' } });
    Object.defineProperty(globalThis, 'caches', {
      configurable: true,
      value: { open: vi.fn(async () => ({ match: vi.fn(async () => new Response(new Uint8Array([1, 2, 3]))) })) },
    });
    try {
      const fresh = await import('@/src/features/video-subtitle/offscreen/sileroVad');
      const res = await fresh.detectSpeechSegments(new Float32Array(512).fill(0.2));
      expect(res.fallback).toBe(true);
      expect(res.reason).toContain('shared run boom');
      expect(release).toHaveBeenCalledTimes(1);
      // Successful shared-session run hits finally -> releaseSharedSileroVadSession()
      run.mockResolvedValueOnce({ output: { data: new Float32Array([0.8]) }, stateN: { data: new Float32Array(256), dims: [2, 1, 128] } });
      const ok = await fresh.detectSpeechSegments(new Float32Array(512).fill(0.2));
      expect(ok.fallback).toBe(false);
      await fresh.disposeSharedSileroVadSession();
    } finally {
      vi.doUnmock('onnxruntime-web');
      vi.doUnmock('@/src/shared/onnx/wasmBinary');
      Object.defineProperty(globalThis, 'caches', { configurable: true, value: savedCaches });
      Object.defineProperty(globalThis, 'location', { configurable: true, value: savedLocation });
      vi.resetModules();
    }
  });
});
