import { describe, expect, it } from 'vitest';
import {
  LogitsProcessorList,
  NoRepeatNGramLogitsProcessor,
  SuppressTokensLogitsProcessor,
  Tensor,
  WhisperFeatureExtractor,
  WhisperTimeStampLogitsProcessor,
} from '@huggingface/transformers-kokoro';

import {
  computeWhisperInputFeaturesTensor,
  computeWhisperLogMelFeatures,
  extractWhisperMelFilters,
} from '@/src/features/video-subtitle/offscreen/whisperMelSpectrogram';
import {
  FastNoRepeatNGramLogitsProcessor,
  FastWhisperTimestampLogitsProcessor,
  createLiveRepetitionStoppingCriteria,
  installFastWhisperLogitsProcessors,
} from '@/src/features/video-subtitle/offscreen/whisperFastLogits';
import {
  VIDEO_AI_MAX_CUE_COUNT,
  createIncrementalCueMerger,
  getVisibleVideoAiCue,
  mergeVideoAiSubtitleCues,
  normalizeVideoAiSubtitleTimeline,
} from '@/src/features/video-subtitle/content/video-ai/cueTimeline';
import { consolidateVideoAiFullCues } from '@/src/features/video-subtitle/content/video-ai/fullCapture';
import type { VideoAiStabilizedCue } from '@/src/features/video-subtitle/content/video-ai/streamingTranscript';

const SAMPLE_RATE = 16_000;
const VOCAB_SIZE = 51_865;
const EOS_TOKEN_ID = 50_257;
const NO_TIMESTAMPS_TOKEN_ID = 50_363;
const TIMESTAMP_BEGIN = NO_TIMESTAMPS_TOKEN_ID + 1;

function createWhisperConfig(featureSize = 80) {
  return {
    feature_size: featureSize,
    sampling_rate: SAMPLE_RATE,
    hop_length: 160,
    chunk_length: 30,
    n_fft: 400,
    n_samples: 480_000,
    nb_max_frames: 3_000,
    padding_side: 'right',
    padding_value: 0,
  };
}

function synthesizeAudio(seconds: number, seed = 1): Float32Array {
  const length = Math.round(seconds * SAMPLE_RATE);
  const out = new Float32Array(length);
  let state = seed >>> 0;
  for (let i = 0; i < length; i += 1) {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    const noise = (state / 0xffff_ffff - 0.5) * 0.08;
    const t = i / SAMPLE_RATE;
    out[i] = 0.25 * Math.sin(2 * Math.PI * 220 * t)
      + 0.15 * Math.sin(2 * Math.PI * 880 * t)
      + 0.1 * Math.sin(2 * Math.PI * 2_400 * t)
      + noise;
  }
  return out;
}

function maxAbsDiff(actual: Float32Array, expected: Float32Array): number {
  expect(actual.length).toBe(expected.length);
  let maxDiff = 0;
  for (let i = 0; i < actual.length; i += 1) {
    const diff = Math.abs(actual[i]! - expected[i]!);
    if (diff > maxDiff) maxDiff = diff;
  }
  return maxDiff;
}

function makeLogitsTensor(batch: Float32Array[]): Tensor {
  const vocab = batch[0]!.length;
  const flat = new Float32Array(batch.length * vocab);
  for (let i = 0; i < batch.length; i += 1) {
    flat.set(batch[i]!, i * vocab);
  }
  return new Tensor('float32', flat, [batch.length, vocab]);
}

function makeDeterministicLogits(vocabSize = VOCAB_SIZE, seed = 7): Float32Array {
  const out = new Float32Array(vocabSize);
  let state = seed >>> 0;
  for (let i = 0; i < vocabSize; i += 1) {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    out[i] = (state / 0xffff_ffff) * 8 - 4;
  }
  return out;
}

function expectBitIdentical(actual: Float32Array, expected: Float32Array): void {
  expect(actual.length).toBe(expected.length);
  for (let i = 0; i < actual.length; i += 1) {
    if (!Object.is(actual[i], expected[i])) {
      throw new Error(`Logit mismatch at index ${i}: actual=${actual[i]}, expected=${expected[i]}`);
    }
  }
}

describe('whisperMelSpectrogram', () => {
  it.each([
    ['empty', new Float32Array(0)],
    ['ultra-short 50 samples', synthesizeAudio(50 / SAMPLE_RATE, 2)],
    ['0.5s', synthesizeAudio(0.5, 3)],
    ['4.5s', synthesizeAudio(4.5, 4)],
    ['8s', synthesizeAudio(8, 5)],
    ['11s', synthesizeAudio(11, 6)],
    ['26s', synthesizeAudio(26, 7)],
    ['near-end reflection 479900 samples', synthesizeAudio(479_900 / SAMPLE_RATE, 8)],
    ['30s', synthesizeAudio(30, 9)],
    ['31s truncated', synthesizeAudio(31, 10)],
    ['silent 11s', new Float32Array(11 * SAMPLE_RATE)],
    ['silent 30s', new Float32Array(30 * SAMPLE_RATE)],
  ])('matches stock WhisperFeatureExtractor within 1e-4 for %s audio', async (_label, audio) => {
    const extractor = new WhisperFeatureExtractor(createWhisperConfig(80));
    const callableProcessor = Object.assign(
      async () => ({}),
      { feature_extractor: extractor },
    );

    const stock = await extractor(audio);
    const fast = computeWhisperInputFeaturesTensor(audio, callableProcessor, Tensor);
    expect(fast).not.toBeNull();
    expect(fast!.dims).toEqual([1, 80, 3_000]);
    expect(maxAbsDiff(fast!.data as Float32Array, stock.input_features.data as Float32Array)).toBeLessThan(1e-4);

    // Repeat call hits WeakMap cache cleanly.
    const cached = computeWhisperInputFeaturesTensor(audio, callableProcessor, Tensor);
    expect(cached).not.toBeNull();
    expect(maxAbsDiff(cached!.data as Float32Array, stock.input_features.data as Float32Array)).toBeLessThan(1e-4);
  });

  it('matches stock WhisperFeatureExtractor for 128-mel configs and right-reflection inactive edge', async () => {
    const extractor = new WhisperFeatureExtractor(createWhisperConfig(128));
    // Active audio ending just before right-reflection region (480000 - 40 - 1 = 479959).
    const audio = synthesizeAudio(479_900 / SAMPLE_RATE, 11);
    const stock = await extractor(audio);
    const melFilters = extractWhisperMelFilters(extractor);
    expect(melFilters).not.toBeNull();
    const fast = computeWhisperLogMelFeatures(audio, melFilters!);
    expect(maxAbsDiff(fast, stock.input_features.data as Float32Array)).toBeLessThan(1e-4);

    const edgeAudio = new Float32Array(479_700);
    edgeAudio[479_650] = 0.25;
    const edgeStock = await extractor(edgeAudio);
    const edgeFast = computeWhisperLogMelFeatures(edgeAudio, melFilters!, { nMels: 128 });
    expect(maxAbsDiff(edgeFast, edgeStock.input_features.data as Float32Array)).toBeLessThan(1e-4);
  });

  it('extracts mel filters safely and returns null for invalid/incompatible processors', () => {
    expect(extractWhisperMelFilters(null)).toBeNull();
    expect(extractWhisperMelFilters('bad')).toBeNull();
    expect(extractWhisperMelFilters({})).toBeNull();
    expect(extractWhisperMelFilters({ config: {} })).toBeNull();
    expect(extractWhisperMelFilters({ config: { mel_filters: new Float32Array(0) } })).toBeNull();
    const flat = new Float32Array(80 * 201);
    expect(extractWhisperMelFilters({ config: { mel_filters: flat } })).toBe(flat);
    expect(extractWhisperMelFilters({ config: { mel_filters: [] } })).toBeNull();
    expect(extractWhisperMelFilters({ config: { mel_filters: [[]] } })).toBeNull();
    expect(extractWhisperMelFilters({ config: { mel_filters: [[1, 2], [1]] } })).toBeNull();
    expect(extractWhisperMelFilters({ config: { mel_filters: [[1, Number.NaN]] } })).toBeNull();
    expect(extractWhisperMelFilters({ config: { mel_filters: [[0, 1], [0, 0]] } })).toEqual(new Float32Array([0, 1, 0, 0]));

    // Incompatible processor configs return null so callers fall back to stock processor(audio).
    expect(computeWhisperInputFeaturesTensor(new Float32Array(16), null, Tensor)).toBeNull();
    expect(computeWhisperInputFeaturesTensor(new Float32Array(16), {}, Tensor)).toBeNull();
    expect(computeWhisperInputFeaturesTensor(new Float32Array(16), { config: { sampling_rate: 8_000 } }, Tensor)).toBeNull();
    expect(computeWhisperInputFeaturesTensor(new Float32Array(16), { config: { n_fft: 512 } }, Tensor)).toBeNull();
    expect(computeWhisperInputFeaturesTensor(new Float32Array(16), { config: { n_fft: 400 } }, Tensor)).toBeNull();
    expect(computeWhisperInputFeaturesTensor(new Float32Array(16), {
      config: { mel_filters: new Float32Array(201), feature_size: 2 },
    }, Tensor)).toBeNull();
    expect(computeWhisperInputFeaturesTensor(new Float32Array(16), {
      config: { mel_filters: new Float32Array(201), feature_size: 0, hop_length: 0, n_samples: -1, nb_max_frames: 0 },
    }, Tensor)).not.toBeNull();
  });

  it('validates computeWhisperLogMelFeatures options and handles compiled-cache dimension changes', () => {
    const validFilters = new Float32Array(2 * 201);
    validFilters[5] = 1;
    expect(() => computeWhisperLogMelFeatures(new Float32Array(16), new Float32Array(10))).toThrow(RangeError);
    expect(() => computeWhisperLogMelFeatures(new Float32Array(16), new Float32Array(257), { nFft: 512 })).toThrow(RangeError);
    expect(() => computeWhisperLogMelFeatures(new Float32Array(16), validFilters, { hopLength: 0 })).toThrow(RangeError);
    expect(() => computeWhisperLogMelFeatures(new Float32Array(16), validFilters, { nSamples: 100 })).toThrow(RangeError);
    expect(() => computeWhisperLogMelFeatures(new Float32Array(16), validFilters, { nbMaxFrames: 0 })).toThrow(RangeError);

    // Hit and miss compiledMelCache for the same Float32Array under different nMels.
    const out2 = computeWhisperLogMelFeatures(new Float32Array(400), validFilters, { nMels: 2, nSamples: 400, nbMaxFrames: 2 });
    const out2Cached = computeWhisperLogMelFeatures(new Float32Array(400), validFilters, { nMels: 2, nSamples: 400, nbMaxFrames: 2 });
    expect(out2Cached).toEqual(out2);
    expect(() => computeWhisperLogMelFeatures(new Float32Array(400), validFilters, { nMels: 1 })).toThrow(RangeError);

    const dualFilters = new Float32Array(4 * 201);
    expect(computeWhisperLogMelFeatures(new Float32Array(400), dualFilters, { nMels: 4, nSamples: 400, nbMaxFrames: 2 }).length).toBe(8);
    expect(computeWhisperLogMelFeatures(new Float32Array(400), dualFilters, { nMels: 4, nSamples: 400, nbMaxFrames: 2 }).length).toBe(8);
  });
});

describe('whisperFastLogits', () => {
  it('matches stock WhisperTimeStampLogitsProcessor bit-identically across normal, forced, and degenerate cases', () => {
    const genConfig = {
      eos_token_id: [EOS_TOKEN_ID, EOS_TOKEN_ID + 1],
      no_timestamps_token_id: NO_TIMESTAMPS_TOKEN_ID,
      max_initial_timestamp_index: 50,
    };
    const initTokens = [50_258, 50_259, 50_359, NO_TIMESTAMPS_TOKEN_ID];
    const stock = new WhisperTimeStampLogitsProcessor(genConfig as unknown as ConstructorParameters<typeof WhisperTimeStampLogitsProcessor>[0], initTokens);
    const fast = new FastWhisperTimestampLogitsProcessor(genConfig, initTokens);
    expect(fast.begin_index).toBe(stock.begin_index);

    const genConfigNoArray = {
      eos_token_id: EOS_TOKEN_ID,
      no_timestamps_token_id: NO_TIMESTAMPS_TOKEN_ID,
    };
    const initNormal = [50_258, 50_259, 50_359];
    const stockNormal = new WhisperTimeStampLogitsProcessor(genConfigNoArray as unknown as ConstructorParameters<typeof WhisperTimeStampLogitsProcessor>[0], initNormal);
    const fastNormal = new FastWhisperTimestampLogitsProcessor(genConfigNoArray, initNormal);
    expect(fastNormal.begin_index).toBe(stockNormal.begin_index);
    expect(fastNormal.max_initial_timestamp_index).toBeNull();

    const makeTextWins = () => {
      const a = makeDeterministicLogits(VOCAB_SIZE, 1);
      a[100] = 12;
      return a;
    };
    const makeTsMaxWins = () => {
      const a = makeDeterministicLogits(VOCAB_SIZE, 2);
      a[TIMESTAMP_BEGIN + 10] = 12;
      return a;
    };
    const makeTsSumWins = () => {
      const a = new Float32Array(VOCAB_SIZE).fill(-20);
      a[100] = 1.0;
      for (let j = TIMESTAMP_BEGIN; j < TIMESTAMP_BEGIN + 10; j += 1) {
        a[j] = 0.0; // logsumexp = log(10) ≈ 2.3 > 1.0 while maxTs = 0.0 < 1.0
      }
      return a;
    };
    const makeTsSumLosesClose = () => {
      const a = new Float32Array(VOCAB_SIZE).fill(-20);
      a[100] = 2.0;
      a[TIMESTAMP_BEGIN] = 0.0;
      a[TIMESTAMP_BEGIN + 1] = 0.0; // logsumexp = log(2) ≈ 0.69 < 2.0, within log(1501)
      a[TIMESTAMP_BEGIN + 20] = -Infinity;
      return a;
    };
    const makeAllNegInf = () => new Float32Array(VOCAB_SIZE).fill(-Infinity);
    const makeHuge = () => {
      const a = new Float32Array(VOCAB_SIZE).fill(-1e30);
      a[10] = 1e30;
      a[TIMESTAMP_BEGIN + 5] = 1e30;
      a[TIMESTAMP_BEGIN + 6] = 1e30;
      return a;
    };
    const makeTextNegInfTsFinite = () => {
      const a = new Float32Array(VOCAB_SIZE).fill(-Infinity);
      a[TIMESTAMP_BEGIN + 3] = 0;
      return a;
    };

    const cases: Array<{ ids: bigint[][]; logits: Float32Array[] }> = [
      // begin_index forced timestamp (tests early continue matching stock @4.2.0)
      { ids: [initNormal.map(BigInt)], logits: [makeTextWins()] },
      // seqLen === 1 ending in timestamp -> penultimateWasTimestamp = true -> mask timestamps
      { ids: [[...initNormal, TIMESTAMP_BEGIN].map(BigInt)], logits: [makeTsMaxWins()] },
      // seqLen >= 2, timestamp pair -> mask timestamps
      { ids: [[...initNormal, TIMESTAMP_BEGIN, TIMESTAMP_BEGIN + 5].map(BigInt)], logits: [makeTsMaxWins()] },
      // seqLen >= 2, single timestamp after text -> mask < eos
      { ids: [[...initNormal, 42, TIMESTAMP_BEGIN + 5].map(BigInt)], logits: [makeTextWins()] },
      // Normal text step: text wins far beyond log(tsCount)
      { ids: [[...initNormal, TIMESTAMP_BEGIN, 42, 43].map(BigInt)], logits: [makeTextWins()] },
      // Normal text step: maxTs > maxText
      { ids: [[...initNormal, TIMESTAMP_BEGIN, 42, 43].map(BigInt)], logits: [makeTsMaxWins()] },
      // Normal text step: maxTs < maxText, logsumexp > maxText
      { ids: [[...initNormal, TIMESTAMP_BEGIN, 42, 43].map(BigInt)], logits: [makeTsSumWins()] },
      // Normal text step: close gap, logsumexp < maxText
      { ids: [[...initNormal, TIMESTAMP_BEGIN, 42, 43].map(BigInt)], logits: [makeTsSumLosesClose()] },
      // Degenerate: all -Infinity
      { ids: [[...initNormal, TIMESTAMP_BEGIN, 42].map(BigInt)], logits: [makeAllNegInf()] },
      // Degenerate: huge +/-1e30 values
      { ids: [[...initNormal, TIMESTAMP_BEGIN, 42].map(BigInt)], logits: [makeHuge()] },
      // Degenerate: all text -Infinity, ts finite
      { ids: [[...initNormal, TIMESTAMP_BEGIN, 42].map(BigInt)], logits: [makeTextNegInfTsFinite()] },
      // Multi-batch combining two distinct paths
      {
        ids: [
          [...initNormal, TIMESTAMP_BEGIN, 42, 43].map(BigInt),
          [...initNormal, 42, TIMESTAMP_BEGIN + 2].map(BigInt),
        ],
        logits: [makeTsSumWins(), makeTsSumLosesClose()],
      },
    ];

    for (const testCase of cases) {
      const stockTensor = makeLogitsTensor(testCase.logits.map((row) => row.slice()));
      const fastTensor = makeLogitsTensor(testCase.logits.map((row) => row.slice()));
      const fastDirectTensor = makeLogitsTensor(testCase.logits.map((row) => row.slice()));

      stockNormal(testCase.ids, stockTensor);
      (fastNormal as unknown as (ids: bigint[][], logits: Tensor) => Tensor)(testCase.ids, fastTensor);
      fastNormal._call(testCase.ids, fastDirectTensor as unknown as Parameters<typeof fastNormal._call>[1]);

      expectBitIdentical(fastTensor.data as Float32Array, stockTensor.data as Float32Array);
      expectBitIdentical(fastDirectTensor.data as Float32Array, stockTensor.data as Float32Array);
    }

    // Verify fast with initTokens ending in no_timestamps_token_id matches stock.
    const s2 = makeLogitsTensor([makeTextWins()]);
    const f2 = makeLogitsTensor([makeTextWins()]);
    const ids2 = [initTokens.slice(0, -1).map(BigInt)];
    stock(ids2, s2);
    fast._call(ids2, f2 as unknown as Parameters<typeof fast._call>[1]);
    expectBitIdentical(f2.data as Float32Array, s2.data as Float32Array);

    // Empty initTokens branch.
    const emptyInit = new FastWhisperTimestampLogitsProcessor(genConfigNoArray, []);
    expect(emptyInit.begin_index).toBe(0);
  });

  it('matches stock NoRepeatNGramLogitsProcessor bit-identically with incremental state resets and edge cases', () => {
    const compareSequence = (n: number, sequence: bigint[]) => {
      const stock = new NoRepeatNGramLogitsProcessor(n);
      const fast = new FastNoRepeatNGramLogitsProcessor(n);
      for (let len = 1; len <= sequence.length; len += 1) {
        const prefix = [sequence.slice(0, len)];
        const base = makeDeterministicLogits(VOCAB_SIZE, len + 100);
        const sTensor = makeLogitsTensor([base.slice()]);
        const fTensor = makeLogitsTensor([base.slice()]);
        stock(prefix, sTensor);
        fast._call(prefix, fTensor as unknown as Parameters<typeof fast._call>[1]);
        expectBitIdentical(fTensor.data as Float32Array, sTensor.data as Float32Array);
      }
    };

    // 150-token sequence with intentional repeats including duplicate banned tokens.
    const pattern = [10n, 11n, 12n, 13n, 14n, 15n, 16n, 17n];
    const seq150: bigint[] = [];
    for (let i = 0; i < 150; i += 1) {
      seq150.push(pattern[i % pattern.length]!);
    }
    seq150[40] = 99n;
    seq150[80] = 100n;
    compareSequence(8, seq150);
    compareSequence(4, seq150.slice(0, 40));
    compareSequence(1, [5n, 6n, 5n, 7n]);

    // Zero ngram size is a no-op.
    const noopFast = new FastNoRepeatNGramLogitsProcessor(0);
    const noopBase = makeDeterministicLogits(16, 1);
    const noopTensor = makeLogitsTensor([noopBase.slice()]);
    noopFast._call([[1n, 2n, 3n]], noopTensor as unknown as Parameters<typeof noopFast._call>[1]);
    expectBitIdentical(noopTensor.data as Float32Array, noopBase);

    // State shrink, same-length prompt change, batch-size change, and unpackable token fallback.
    const stock3 = new NoRepeatNGramLogitsProcessor(3);
    const fast3 = new FastNoRepeatNGramLogitsProcessor(3);
    const checkBatch = (ids: bigint[][], vocab = 64) => {
      const rows = ids.map((_, idx) => makeDeterministicLogits(vocab, idx + 5));
      const sTensor = makeLogitsTensor(rows.map((r) => r.slice()));
      const fTensor = makeLogitsTensor(rows.map((r) => r.slice()));
      stock3(ids, sTensor);
      fast3._call(ids, fTensor as unknown as Parameters<typeof fast3._call>[1]);
      expectBitIdentical(fTensor.data as Float32Array, sTensor.data as Float32Array);
    };
    checkBatch([[1n, 2n, 3n, 1n, 2n]]);
    checkBatch([[1n, 2n, 3n]]); // shrink triggers reset
    checkBatch([[1n, 4n, 3n]]); // same length, middle token changed
    checkBatch([[1n, 4n, 3n], [5n, 6n, 5n]]); // batch size 1 -> 2
    checkBatch([[1n]]); // batch size 2 -> 1, row.length < prefixLen
    checkBatch([[1n, 2n, 3n, 2_000_000n, 1n, 2n, 3n, 2_000_000n, 1n, 2n]], 64); // unpackable token -> stringMap + duplicates
    checkBatch([[1n, 2n, 3n, 2_000_000n, 1n, 2n, 9n, 1n, 2n]], 64); // stringMap repeat & new ban
    checkBatch([[1n, 2n, 3n, 2_000_000n, 1n, 2n, 9n, 1n, 2n, 4n, 5n]], 64); // stringMap no-ban lookup
    checkBatch([[2_000_000n, 1n, 2n, 3n]], 64); // unpackable token at index 0 hits idx < prefixLen when packed=false
  });

  it('installs and restores fast processors idempotently on callable and object models', () => {
    // Non-hookable inputs return safe no-op disposers.
    expect(() => installFastWhisperLogitsProcessors(null)()).not.toThrow();
    expect(() => installFastWhisperLogitsProcessors({})()).not.toThrow();
    const nonConfigurable = {};
    Object.defineProperty(nonConfigurable, '_get_logits_processor', {
      value: () => null,
      configurable: false,
    });
    expect(() => installFastWhisperLogitsProcessors(nonConfigurable)()).not.toThrow();
    const nonExtensible = Object.preventExtensions(Object.create({ _get_logits_processor: () => null }));
    expect(() => installFastWhisperLogitsProcessors(nonExtensible)()).not.toThrow();

    // Callable model (matches transformers.js WhisperForConditionalGeneration).
    const baseFn = () => {
      const list = new LogitsProcessorList();
      list.push(new WhisperTimeStampLogitsProcessor({
        eos_token_id: EOS_TOKEN_ID,
        no_timestamps_token_id: NO_TIMESTAMPS_TOKEN_ID,
      } as unknown as ConstructorParameters<typeof WhisperTimeStampLogitsProcessor>[0], [50_258, 50_259]));
      list.push(new NoRepeatNGramLogitsProcessor(4));
      list.push(new SuppressTokensLogitsProcessor([1, 2]));
      list.processors.push(null, 42);
      return list;
    };
    const callableModel = Object.assign(function modelCall() {}, { _get_logits_processor: baseFn });
    const restore = installFastWhisperLogitsProcessors(callableModel);
    const wrappedFn = callableModel._get_logits_processor;
    expect(wrappedFn).not.toBe(baseFn);

    // Second install is idempotent (no double wrap).
    const noopRestore = installFastWhisperLogitsProcessors(callableModel);
    expect(callableModel._get_logits_processor).toBe(wrappedFn);
    noopRestore();
    expect(callableModel._get_logits_processor).toBe(wrappedFn);

    const list = callableModel._get_logits_processor() as LogitsProcessorList;
    expect(list.processors[0]).toBeInstanceOf(FastWhisperTimestampLogitsProcessor);
    expect(list.processors[1]).toBeInstanceOf(FastNoRepeatNGramLogitsProcessor);
    expect(list.processors[2]).toBeInstanceOf(SuppressTokensLogitsProcessor);

    // Restoring removes hook and double-restore is a no-op.
    restore();
    expect(callableModel._get_logits_processor).toBe(baseFn);
    restore();
    expect(callableModel._get_logits_processor).toBe(baseFn);

    // Prototype method restoration deletes own override, and non-list return passes through untouched.
    const protoModel = Object.create({
      _get_logits_processor: () => ({ notAList: true }),
    });
    const restoreProto = installFastWhisperLogitsProcessors(protoModel);
    expect(protoModel._get_logits_processor()).toEqual({ notAList: true });
    restoreProto();
    expect(Object.prototype.hasOwnProperty.call(protoModel, '_get_logits_processor')).toBe(false);
  });

  it('detects live short-period repetition loops while ignoring timestamps, EOS, and short text', () => {
    const criteria = createLiveRepetitionStoppingCriteria({
      maxShortPeriodLoops: 5,
      minTokensBeforeCheck: 12,
      eosTokenId: EOS_TOKEN_ID,
      timestampBegin: TIMESTAMP_BEGIN,
    });

    // Too short -> false
    expect(criteria([[10n, 10n, 10n, 10n, 10n]])).toEqual([false]);
    // Ending with EOS -> false
    expect(criteria([[10n, 10n, 10n, 10n, 10n, 10n, 10n, 10n, 10n, 10n, 10n, BigInt(EOS_TOKEN_ID)]])).toEqual([false]);
    // Timestamp-heavy normal output -> false (timestamps excluded)
    expect(criteria([Array.from({ length: 30 }, (_, i) => BigInt(TIMESTAMP_BEGIN + (i % 2)))])).toEqual([false]);
    // Normal varied speech -> false
    expect(criteria([Array.from({ length: 30 }, (_, i) => BigInt(100 + i))])).toEqual([false]);
    expect(criteria.interrupted).toBe(false);

    // Period-2 loop mixed with Whisper timestamps -> true
    const loopWithTimestamps: bigint[] = [];
    for (let i = 0; i < 6; i += 1) {
      loopWithTimestamps.push(BigInt(TIMESTAMP_BEGIN + i), 42n, 43n, BigInt(TIMESTAMP_BEGIN + i + 1));
    }
    expect(criteria._call([loopWithTimestamps])).toEqual([true]);
    expect(criteria.interrupted).toBe(true);
    expect(criteria.reason).toBe('short-period-loop:period=2,repeats=5');

    // Reset clears flag and reason.
    criteria.reset();
    expect(criteria.interrupted).toBe(false);
    expect(criteria.reason).toBe('');

    // Default options work cleanly.
    const defaultCriteria = createLiveRepetitionStoppingCriteria();
    const period12 = Array.from({ length: 65 }, (_, i) => BigInt(500 + (i % 12)));
    expect(defaultCriteria([period12])).toEqual([true]);
    expect(defaultCriteria.reason).toBe('short-period-loop:period=12,repeats=5');
  });
});

describe('createIncrementalCueMerger', () => {
  const fullPipeline = (
    cues: readonly VideoAiStabilizedCue[],
    afterMerge?: (merged: VideoAiStabilizedCue[]) => VideoAiStabilizedCue[],
  ) => {
    const merged = mergeVideoAiSubtitleCues([...cues]) as VideoAiStabilizedCue[];
    const post = afterMerge ? afterMerge(merged) : merged;
    return normalizeVideoAiSubtitleTimeline(consolidateVideoAiFullCues(post)) as VideoAiStabilizedCue[];
  };

  it('matches full merge identically across a 120-window fixture and keeps finalized prefix objects immutable', () => {
    const merger = createIncrementalCueMerger<VideoAiStabilizedCue>({
      afterMerge: (merged) => merged.filter((cue) => !cue.partial).map((cue) => ({ ...cue })),
      consolidate: consolidateVideoAiFullCues,
    });

    const allCues: VideoAiStabilizedCue[] = [];
    let previousOutput: VideoAiStabilizedCue[] = [];
    let reusedPrefixCount = 0;

    for (let w = 0; w < 120; w += 1) {
      const baseMs = w * 10_000;
      let dirtyFromMs = baseMs;
      if (w > 0) {
        const lastIdx = allCues.length - 1;
        dirtyFromMs = Math.min(dirtyFromMs, allCues[lastIdx]!.startMs);
        allCues[lastIdx] = {
          ...allCues[lastIdx]!,
          partial: false,
          text: `Window ${w - 1} completed sentence here.`,
          durationMs: 2_600,
          spokenEndMs: allCues[lastIdx]!.startMs + 2_600,
        };
      }
      allCues.push({
        cueId: `ai-${w * 2 + 1}`,
        startMs: baseMs,
        durationMs: 2_400,
        spokenEndMs: baseMs + 2_400,
        availableAtMs: 0,
        partial: false,
        text: `Window ${w} opening statement.`,
      });
      allCues.push({
        cueId: `ai-${w * 2 + 2}`,
        startMs: baseMs + 4_500,
        durationMs: 2_000,
        spokenEndMs: baseMs + 6_500,
        availableAtMs: 0,
        partial: true,
        text: `Window ${w} trailing phrase`,
      });

      const incremental = merger.merge(allCues, dirtyFromMs);
      const expected = fullPipeline(allCues, (merged) => merged.filter((cue) => !cue.partial).map((cue) => ({ ...cue })));
      expect(incremental).toEqual(expected);

      if (w >= 2 && previousOutput.length > 0 && Object.is(previousOutput[0], incremental[0])) {
        reusedPrefixCount += 1;
      }
      previousOutput = incremental;
    }

    expect(reusedPrefixCount).toBeGreaterThan(100);

    // Reset clears cached checkpoints.
    merger.reset();
    expect(merger.merge([])).toEqual([]);
  });

  it('handles dirty rollbacks, silent deletions, invalid cues, duration fallbacks, and max-cue truncation', () => {
    const merger = createIncrementalCueMerger<VideoAiStabilizedCue>({
      consolidate: consolidateVideoAiFullCues,
      marginMs: 900,
    });

    const base: VideoAiStabilizedCue[] = [
      { cueId: 'a', startMs: 0, durationMs: Number.NaN, spokenEndMs: 0, availableAtMs: 0, text: 'First sentence.' },
      { cueId: 'bad', startMs: Number.NaN, durationMs: 1_000, spokenEndMs: 0, availableAtMs: 0, text: 'ignored' },
      { cueId: 'b', startMs: 5_000, durationMs: 1_500, spokenEndMs: 6_500, availableAtMs: 0, text: 'Second sentence.' },
      { cueId: 'c', startMs: 10_000, durationMs: 1_500, spokenEndMs: 11_500, availableAtMs: 0, text: 'Third sentence.' },
    ];
    expect(merger.merge(base)).toEqual(fullPipeline(base));

    // Dirty update inside prefix forces checkpoint pop and rollback.
    const modified = base.map((c) => (c.cueId === 'b' ? { ...c, text: 'Second updated sentence.' } : c));
    expect(merger.merge(modified, 5_000)).toEqual(fullPipeline(modified));

    // Silent deletion before checkpoint without lowering dirtyFromMs still stays exact.
    const deleted = modified.filter((c) => c.cueId !== 'a');
    expect(merger.merge(deleted, 10_000)).toEqual(fullPipeline(deleted));

    // Simple merger without afterMerge/consolidate callbacks.
    const plain = createIncrementalCueMerger();
    const pair = [
      { startMs: 0, durationMs: 1_000, text: 'Alpha.' },
      { startMs: 10_000, durationMs: 1_000, text: 'Beta.' },
    ];
    const firstPlain = plain.merge(pair);
    const secondPlain = plain.merge([...pair, { startMs: 20_000, durationMs: 1_000, text: 'Gamma.' }], 20_000);
    expect(Object.is(firstPlain[0], secondPlain[0])).toBe(true);
    expect(secondPlain).toHaveLength(3);

    // Trigger VIDEO_AI_MAX_CUE_COUNT truncation fallback cleanly.
    const capMerger = createIncrementalCueMerger();
    const large: VideoAiStabilizedCue[] = [];
    for (let i = 0; i < VIDEO_AI_MAX_CUE_COUNT; i += 1) {
      large.push({ cueId: `k-${i}`, startMs: i * 4_000, durationMs: 1_000, spokenEndMs: i * 4_000 + 1_000, availableAtMs: 0, text: `Cue ${i}.` });
    }
    expect(capMerger.merge(large)).toHaveLength(VIDEO_AI_MAX_CUE_COUNT);
    const overflow = [
      ...large,
      { cueId: 'overflow-1', startMs: VIDEO_AI_MAX_CUE_COUNT * 4_000, durationMs: 1_000, availableAtMs: 0, text: 'Overflow one.' },
      { cueId: 'overflow-2', startMs: (VIDEO_AI_MAX_CUE_COUNT + 1) * 4_000, durationMs: 1_000, availableAtMs: 0, text: 'Overflow two.' },
    ];
    const incOverflow = capMerger.merge(overflow, VIDEO_AI_MAX_CUE_COUNT * 4_000);
    const fullOverflow = normalizeVideoAiSubtitleTimeline(mergeVideoAiSubtitleCues(overflow));
    expect(incOverflow).toEqual(fullOverflow);

    // Single cue cannot create checkpoints; duplicate/out-of-order raw spans stay safe.
    const singleMerger = createIncrementalCueMerger();
    expect(singleMerger.merge([{ startMs: 0, durationMs: 1_000, text: 'Only one.' }])).toHaveLength(1);
    expect(singleMerger.merge([
      { startMs: 0, durationMs: 1_000, text: 'One.' },
      { startMs: 1_200, durationMs: 1_000, text: 'Two.' },
      { startMs: 10_000, durationMs: 1_000, text: 'Three.' },
    ], 1_200)).toHaveLength(3);

    // 12,000 cue cap is active.
    expect(VIDEO_AI_MAX_CUE_COUNT).toBe(12_000);

    // Continuous 0ms-gap speech creates safe checkpoints and matches full pipeline identically,
    // including duplicate-start twin cues, trailing invalid cues, and late out-of-order tail arrivals.
    const contMerger = createIncrementalCueMerger<VideoAiStabilizedCue>({
      consolidate: consolidateVideoAiFullCues,
    });
    const contCues: VideoAiStabilizedCue[] = [];
    for (let i = 0; i < 40; i += 1) {
      contCues.push({
        cueId: `c-${i}`,
        startMs: i * 2_000,
        durationMs: 2_000,
        spokenEndMs: (i + 1) * 2_000,
        availableAtMs: 0,
        text: `Continuous sentence index ${i} unique phrase.`,
      });
      expect(contMerger.merge(contCues, i * 2_000)).toEqual(fullPipeline(contCues));
    }
    // Append invalid cue then valid cue on fast path.
    const withTrailingInvalid: VideoAiStabilizedCue[] = [
      ...contCues,
      { cueId: 'inv', startMs: Number.NaN, durationMs: 1_000, spokenEndMs: 0, availableAtMs: 0, text: 'bad' },
      { cueId: 'after-inv', startMs: 80_000, durationMs: 2_000, spokenEndMs: 82_000, availableAtMs: 0, text: 'After invalid.' },
    ];
    expect(contMerger.merge(withTrailingInvalid, 80_000)).toEqual(fullPipeline(withTrailingInvalid));
    // Re-seed clean fast path then inject a late out-of-order cue into tail to force rollback.
    contMerger.reset();
    expect(contMerger.merge(contCues)).toEqual(fullPipeline(contCues));
    const withLateTail: VideoAiStabilizedCue[] = [
      ...contCues,
      { cueId: 'late', startMs: 500, durationMs: 1_000, spokenEndMs: 1_500, availableAtMs: 0, text: 'Late arrival.' },
    ];
    expect(contMerger.merge(withLateTail, 80_000)).toEqual(fullPipeline(withLateTail));

    // Duplicate startMs at continuous boundary skips unsafe continuous checkpoint cleanly.
    const twinMerger = createIncrementalCueMerger<VideoAiStabilizedCue>();
    const twins: VideoAiStabilizedCue[] = [
      { cueId: 't0', startMs: 0, durationMs: 2_000, spokenEndMs: 2_000, availableAtMs: 0, text: 'Twin zero.' },
      { cueId: 't1', startMs: 2_000, durationMs: 2_000, spokenEndMs: 4_000, availableAtMs: 0, text: 'Twin two a.' },
      { cueId: 't2', startMs: 2_000, durationMs: 10_000, spokenEndMs: 12_000, availableAtMs: 0, text: 'Twin two long.' },
      { cueId: 't3', startMs: 14_000, durationMs: 1_000, spokenEndMs: 15_000, availableAtMs: 0, text: 'Twin fourteen.' },
    ];
    expect(twinMerger.merge(twins)).toEqual(normalizeVideoAiSubtitleTimeline(mergeVideoAiSubtitleCues(twins)));
    // Fresh merger with > VIDEO_AI_MAX_CUE_COUNT raw cues suppresses checkpoints cleanly when truncated.
    const freshOverflowMerger = createIncrementalCueMerger();
    expect(freshOverflowMerger.merge(overflow)).toHaveLength(VIDEO_AI_MAX_CUE_COUNT);
    const freshOverflowCollapsing = [
      ...large,
      { cueId: 'dup-tail', startMs: (VIDEO_AI_MAX_CUE_COUNT - 1) * 4_000, durationMs: 1_000, availableAtMs: 0, text: `Cue ${VIDEO_AI_MAX_CUE_COUNT - 1}.` },
    ];
    expect(freshOverflowMerger.merge(freshOverflowCollapsing)).toHaveLength(VIDEO_AI_MAX_CUE_COUNT);
    // Overflow with invalid cue present on a checkpointed merger hits full-rebuild invalid-skip branch cleanly.
    const capMergerWithInvalid = createIncrementalCueMerger();
    expect(capMergerWithInvalid.merge(large)).toHaveLength(VIDEO_AI_MAX_CUE_COUNT);
    const overflowWithInvalid: VideoAiStabilizedCue[] = [
      ...large,
      { cueId: 'bad-cap', startMs: Number.NaN, durationMs: 1_000, spokenEndMs: 0, availableAtMs: 0, text: 'bad' },
      {
        cueId: 'overflow-inv',
        startMs: VIDEO_AI_MAX_CUE_COUNT * 4_000,
        durationMs: 1_000,
        spokenEndMs: VIDEO_AI_MAX_CUE_COUNT * 4_000 + 1_000,
        availableAtMs: 0,
        text: 'Overflow inv.',
      },
    ];
    expect(capMergerWithInvalid.merge(overflowWithInvalid, VIDEO_AI_MAX_CUE_COUNT * 4_000)).toEqual(
      normalizeVideoAiSubtitleTimeline(mergeVideoAiSubtitleCues(overflowWithInvalid)),
    );

    // afterMerge emitting an earlier synthetic cue before tailRaw[0] skips checkpoint when rawPtr === 0.
    const syntheticMerger = createIncrementalCueMerger({
      afterMerge: (merged) => [{ startMs: 0, durationMs: 500, text: 'Pre.' }, ...merged],
    });
    expect(syntheticMerger.merge([{ startMs: 5_000, durationMs: 1_000, text: 'Body.' }])).toHaveLength(2);
  });

  it('indexes unsorted and NaN cue arrays in getVisibleVideoAiCue with exact tie-breaking', () => {
    const empty: VideoAiStabilizedCue[] = [];
    expect(getVisibleVideoAiCue(empty, 500)).toBeNull();
    const allNan = [{ startMs: Number.NaN, durationMs: 1_000, text: 'bad' }];
    expect(getVisibleVideoAiCue(allNan, 500)).toBeNull();

    const unsorted = [
      { startMs: 2_000, durationMs: 1_000, text: 'late' },
      { startMs: Number.NaN, durationMs: 1_000, text: 'invalid' },
      { startMs: 1_000, durationMs: 1_000, text: 'tie-first', availableAtMs: 500 },
      { startMs: 1_000, durationMs: 1_000, text: 'tie-second', availableAtMs: 500 },
      { startMs: 0, durationMs: 3_000, text: 'base', availableAtMs: 100 },
    ];
    expect(getVisibleVideoAiCue(unsorted, 1_500)?.text).toBe('tie-first');
    expect(getVisibleVideoAiCue(unsorted, 1_500)?.text).toBe('tie-first');
    expect(getVisibleVideoAiCue(unsorted, 2_500)?.text).toBe('late');
    expect(getVisibleVideoAiCue(unsorted, 4_000)).toBeNull();
  });
});
