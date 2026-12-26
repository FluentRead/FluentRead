/**
 * @file src/features/video-subtitle/offscreen/whisperMelSpectrogram.ts
 * 文件职责：以纯 JS 零额外 ONNX 会话实现与 @huggingface/transformers WhisperFeatureExtractor 数值等价的对数 Mel 频谱提取。
 * 主要内容：预计算周期 Hann 窗与 400 点混合基（16×25）实数 FFT 旋转因子，仅对有效音频帧执行 STFT、稀疏 Mel 滤波器点积与 Whisper 对数归一化，静音尾帧直接填充归一化下限并按 processor WeakMap 缓存滤波器。
 * 模块边界：不依赖 Transformers.js 运行时或 WebGPU/WASM 会话；仅处理 Whisper 标准 n_fft=400 配置，滤波器不可用或配置不兼容时返回 null 交由调用方回退默认 processor。
 */

const DEFAULT_N_FFT = 400;
const DEFAULT_HOP_LENGTH = 160;
const DEFAULT_N_SAMPLES = 480_000;
const DEFAULT_NB_MAX_FRAMES = 3_000;
const DEFAULT_SAMPLING_RATE = 16_000;
const MEL_FLOOR = 1e-10;
const LOG10_MEL_FLOOR = -10;
const MAX_NORM_DYNAMIC_RANGE = 8;
const LOG_NORM_OFFSET = 4;
const LOG_NORM_SCALE = 4;

// Whisper STFT uses a 400-point periodic Hann window (201 positive frequency bins).
const FFT_SIZE = 400;
const FFT_HALF_PLUS_ONE = 201;
const FFT_N1 = 16;
const FFT_N2 = 25;
const FFT_HALF_N2 = 13; // Real input makes k2 = 13..24 conjugate-symmetric to k2 = 1..12.

interface WhisperLogMelOptions {
  nFft?: number;
  hopLength?: number;
  nSamples?: number;
  nMels?: number;
  nbMaxFrames?: number;
}

interface CompiledMelFilters {
  readonly nMels: number;
  readonly nFreqBins: number;
  readonly weights: Float32Array;
  readonly starts: Int32Array;
  readonly ends: Int32Array;
}

interface CachedProcessorMeta {
  readonly melFilters: Float32Array;
  readonly nFft: number;
  readonly hopLength: number;
  readonly nSamples: number;
  readonly nMels: number;
  readonly nbMaxFrames: number;
  readonly compiled: CompiledMelFilters;
}

interface ProcessorConfigLike {
  mel_filters?: unknown;
  n_fft?: unknown;
  hop_length?: unknown;
  n_samples?: unknown;
  feature_size?: unknown;
  nb_max_frames?: unknown;
  sampling_rate?: unknown;
}

interface FeatureExtractorLike {
  config?: ProcessorConfigLike;
}

interface ProcessorLike extends FeatureExtractorLike {
  feature_extractor?: FeatureExtractorLike;
}

function buildPeriodicHannWindow(length: number): Float64Array {
  const win = new Float64Array(length);
  const factor = (2 * Math.PI) / length;
  for (let i = 0; i < length; i += 1) {
    win[i] = 0.5 - 0.5 * Math.cos(i * factor);
  }
  return win;
}

// Precomputed twiddle tables for Cooley-Tukey 400 = 16 × 25 real FFT.
const HANN_WINDOW_400 = buildPeriodicHannWindow(FFT_SIZE);

const DFT5_COS1 = Math.cos((2 * Math.PI) / 5);
const DFT5_SIN1 = Math.sin((2 * Math.PI) / 5);
const DFT5_COS2 = Math.cos((4 * Math.PI) / 5);
const DFT5_SIN2 = Math.sin((4 * Math.PI) / 5);

const TWIDDLE_5_RE = new Float64Array(5);
const TWIDDLE_5_IM = new Float64Array(5);
for (let t = 0; t < 5; t += 1) {
  const angle = (-2 * Math.PI * t) / 5;
  TWIDDLE_5_RE[t] = Math.cos(angle);
  TWIDDLE_5_IM[t] = Math.sin(angle);
}

const TWIDDLE_25_RE = new Float64Array(5 * 5);
const TWIDDLE_25_IM = new Float64Array(5 * 5);
for (let r = 0; r < 5; r += 1) {
  for (let c = 0; c < 5; c += 1) {
    const angle = (-2 * Math.PI * r * c) / 25;
    TWIDDLE_25_RE[r * 5 + c] = Math.cos(angle);
    TWIDDLE_25_IM[r * 5 + c] = Math.sin(angle);
  }
}

const TWIDDLE_400_RE = new Float64Array(FFT_HALF_N2 * FFT_N1);
const TWIDDLE_400_IM = new Float64Array(FFT_HALF_N2 * FFT_N1);
for (let k2 = 0; k2 < FFT_HALF_N2; k2 += 1) {
  for (let n1 = 0; n1 < FFT_N1; n1 += 1) {
    const angle = (-2 * Math.PI * n1 * k2) / FFT_SIZE;
    TWIDDLE_400_RE[k2 * FFT_N1 + n1] = Math.cos(angle);
    TWIDDLE_400_IM[k2 * FFT_N1 + n1] = Math.sin(angle);
  }
}

const TWIDDLE_16_RE = new Float64Array(8);
const TWIDDLE_16_IM = new Float64Array(8);
for (let k = 0; k < 8; k += 1) {
  const angle = (-2 * Math.PI * k) / FFT_N1;
  TWIDDLE_16_RE[k] = Math.cos(angle);
  TWIDDLE_16_IM[k] = Math.sin(angle);
}

const BITREV_16 = new Int32Array([0, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15]);

// Reusable single-thread scratch buffers (zero per-frame allocations).
const SCRATCH_FRAME = new Float64Array(FFT_SIZE);
const SCRATCH_25_MID_RE = new Float64Array(25);
const SCRATCH_25_MID_IM = new Float64Array(25);
const SCRATCH_STAGE_RE = new Float64Array(FFT_HALF_N2 * FFT_N1);
const SCRATCH_STAGE_IM = new Float64Array(FFT_HALF_N2 * FFT_N1);
const SCRATCH_FFT16_RE = new Float64Array(FFT_N1);
const SCRATCH_FFT16_IM = new Float64Array(FFT_N1);
const SCRATCH_POWER = new Float32Array(FFT_HALF_PLUS_ONE);

const compiledMelCache = new WeakMap<Float32Array, CompiledMelFilters>();
const processorCache = new WeakMap<object, CachedProcessorMeta>();

function reflectOffset(index: number, maxIndex: number): number {
  return Math.abs(((index + maxIndex) % (2 * maxIndex)) - maxIndex);
}

function forwardRealFft400Power(frame: Float64Array, outPower: Float32Array): void {
  // Stage 1: 16 real 25-point DFTs (k2 = 0..12 only via Hermitian symmetry).
  for (let n1 = 0; n1 < FFT_N1; n1 += 1) {
    // Inner 5-point real DFTs across stride-5 positions (5×5 Cooley-Tukey).
    for (let r = 0; r < 5; r += 1) {
      const base = n1 + FFT_N1 * r;
      const x0 = frame[base]!;
      const x1 = frame[base + 80]!;
      const x2 = frame[base + 160]!;
      const x3 = frame[base + 240]!;
      const x4 = frame[base + 320]!;

      const s1 = x1 + x4;
      const d1 = x1 - x4;
      const s2 = x2 + x3;
      const d2 = x2 - x3;

      const row = r * 5;
      SCRATCH_25_MID_RE[row] = x0 + s1 + s2;
      SCRATCH_25_MID_IM[row] = 0;

      const r1 = x0 + s1 * DFT5_COS1 + s2 * DFT5_COS2;
      const i1 = -d1 * DFT5_SIN1 - d2 * DFT5_SIN2;
      SCRATCH_25_MID_RE[row + 1] = r1;
      SCRATCH_25_MID_IM[row + 1] = i1;
      SCRATCH_25_MID_RE[row + 4] = r1;
      SCRATCH_25_MID_IM[row + 4] = -i1;

      const r2 = x0 + s1 * DFT5_COS2 + s2 * DFT5_COS1;
      const i2 = -d1 * DFT5_SIN2 + d2 * DFT5_SIN1;
      SCRATCH_25_MID_RE[row + 2] = r2;
      SCRATCH_25_MID_IM[row + 2] = i2;
      SCRATCH_25_MID_RE[row + 3] = r2;
      SCRATCH_25_MID_IM[row + 3] = -i2;
    }

    // Outer 5-point complex DFTs with twiddle W_25^(r * c) for k2 = c + 5*q <= 12.
    for (let k2 = 0; k2 < FFT_HALF_N2; k2 += 1) {
      const c = k2 % 5;
      const q = (k2 - c) / 5;
      let sumRe = 0;
      let sumIm = 0;
      for (let r = 0; r < 5; r += 1) {
        const idx = r * 5 + c;
        const mr = SCRATCH_25_MID_RE[idx]!;
        const mi = SCRATCH_25_MID_IM[idx]!;
        const w25 = TWIDDLE_25_RE[idx]!;
        const w25i = TWIDDLE_25_IM[idx]!;
        // Multiply by W_25^(r*c) then by W_5^(r*q).
        const tRe = mr * w25 - mi * w25i;
        const tIm = mr * w25i + mi * w25;
        const outerIdx = (r * q) % 5;
        const oRe = TWIDDLE_5_RE[outerIdx]!;
        const oIm = TWIDDLE_5_IM[outerIdx]!;
        sumRe += tRe * oRe - tIm * oIm;
        sumIm += tRe * oIm + tIm * oRe;
      }

      // Stage 2: fuse W_400^(n1 * k2) twiddle multiplication.
      const dst = k2 * FFT_N1 + n1;
      const twRe = TWIDDLE_400_RE[dst]!;
      const twIm = TWIDDLE_400_IM[dst]!;
      SCRATCH_STAGE_RE[dst] = sumRe * twRe - sumIm * twIm;
      SCRATCH_STAGE_IM[dst] = sumRe * twIm + sumIm * twRe;
    }
  }

  // Stage 3: 13 complex 16-point radix-2 DIF/DIT FFTs producing all 201 bins.
  for (let k2 = 0; k2 < FFT_HALF_N2; k2 += 1) {
    const srcBase = k2 * FFT_N1;
    for (let i = 0; i < FFT_N1; i += 1) {
      const rev = BITREV_16[i]!;
      SCRATCH_FFT16_RE[i] = SCRATCH_STAGE_RE[srcBase + rev]!;
      SCRATCH_FFT16_IM[i] = SCRATCH_STAGE_IM[srcBase + rev]!;
    }

    for (let half = 1; half < FFT_N1; half <<= 1) {
      const step = half << 1;
      const twStride = FFT_N1 / step;
      for (let group = 0; group < FFT_N1; group += step) {
        for (let j = 0; j < half; j += 1) {
          const twIdx = j * twStride;
          const wr = TWIDDLE_16_RE[twIdx]!;
          const wi = TWIDDLE_16_IM[twIdx]!;
          const even = group + j;
          const odd = even + half;
          const oRe = SCRATCH_FFT16_RE[odd]!;
          const oIm = SCRATCH_FFT16_IM[odd]!;
          const tRe = wr * oRe - wi * oIm;
          const tIm = wr * oIm + wi * oRe;
          const eRe = SCRATCH_FFT16_RE[even]!;
          const eIm = SCRATCH_FFT16_IM[even]!;
          SCRATCH_FFT16_RE[even] = eRe + tRe;
          SCRATCH_FFT16_IM[even] = eIm + tIm;
          SCRATCH_FFT16_RE[odd] = eRe - tRe;
          SCRATCH_FFT16_IM[odd] = eIm - tIm;
        }
      }
    }

    if (k2 === 0) {
      for (let k1 = 0; k1 <= 8; k1 += 1) {
        const re = SCRATCH_FFT16_RE[k1]!;
        const im = SCRATCH_FFT16_IM[k1]!;
        outPower[k1 * FFT_N2] = re * re + im * im;
      }
    } else {
      for (let k1 = 0; k1 < 8; k1 += 1) {
        const re = SCRATCH_FFT16_RE[k1]!;
        const im = SCRATCH_FFT16_IM[k1]!;
        outPower[k2 + k1 * FFT_N2] = re * re + im * im;
      }
      for (let k1 = 8; k1 < FFT_N1; k1 += 1) {
        const re = SCRATCH_FFT16_RE[k1]!;
        const im = SCRATCH_FFT16_IM[k1]!;
        const mirrorBin = FFT_SIZE - (k2 + k1 * FFT_N2);
        outPower[mirrorBin] = re * re + im * im;
      }
    }
  }
}

function getFeatureExtractorConfig(processor: unknown): ProcessorConfigLike | null {
  if (!processor || (typeof processor !== 'object' && typeof processor !== 'function')) return null;
  const candidate = processor as ProcessorLike;
  const config = candidate.feature_extractor?.config ?? candidate.config;
  return config && typeof config === 'object' ? config : null;
}

function compileMelFilters(melFilters: Float32Array, nMels: number, nFreqBins: number): CompiledMelFilters {
  const cached = compiledMelCache.get(melFilters);
  if (cached && cached.nMels === nMels && cached.nFreqBins === nFreqBins) return cached;

  const starts = new Int32Array(nMels);
  const ends = new Int32Array(nMels);
  for (let m = 0; m < nMels; m += 1) {
    const rowOffset = m * nFreqBins;
    let start = nFreqBins;
    let end = 0;
    for (let k = 0; k < nFreqBins; k += 1) {
      if (melFilters[rowOffset + k] !== 0) {
        if (k < start) start = k;
        end = k + 1;
      }
    }
    starts[m] = start < end ? start : 0;
    ends[m] = end;
  }

  const compiled: CompiledMelFilters = { nMels, nFreqBins, weights: melFilters, starts, ends };
  compiledMelCache.set(melFilters, compiled);
  return compiled;
}

/** 从 Whisper processor 或 FeatureExtractor 中提取扁平化 row-major Mel 滤波器权重 `[nMels, nFreqBins]`。 */
export function extractWhisperMelFilters(processor: unknown): Float32Array | null {
  const config = getFeatureExtractorConfig(processor);
  const raw = config?.mel_filters;
  if (!raw) return null;

  if (raw instanceof Float32Array) {
    return raw.length > 0 ? raw : null;
  }

  if (!Array.isArray(raw) || raw.length === 0) return null;
  const firstRow = raw[0];
  if (!Array.isArray(firstRow) || firstRow.length === 0) return null;

  const nMels = raw.length;
  const nFreqBins = firstRow.length;
  const out = new Float32Array(nMels * nFreqBins);
  for (let m = 0; m < nMels; m += 1) {
    const row = raw[m];
    if (!Array.isArray(row) || row.length !== nFreqBins) return null;
    const rowOffset = m * nFreqBins;
    for (let k = 0; k < nFreqBins; k += 1) {
      const value = row[k];
      if (typeof value !== 'number' || !Number.isFinite(value)) return null;
      out[rowOffset + k] = value;
    }
  }
  return out;
}

function getPositiveInteger(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback;
}

function fillFrameSamples(
  audio: Float32Array,
  activeLen: number,
  nSamples: number,
  wStart: number,
  outFrame: Float64Array,
): void {
  const maxIndex = nSamples - 1;
  for (let j = 0; j < FFT_SIZE; j += 1) {
    const rawIdx = wStart + j;
    let srcIdx: number;
    if (rawIdx < 0) {
      srcIdx = reflectOffset(-rawIdx, maxIndex);
    } else if (rawIdx >= nSamples) {
      srcIdx = reflectOffset(maxIndex - (rawIdx - maxIndex), maxIndex);
    } else {
      srcIdx = rawIdx;
    }
    const sample = srcIdx < activeLen ? audio[srcIdx]! : 0;
    outFrame[j] = sample * HANN_WINDOW_400[j]!;
  }
}

function isFrameStrictlyZero(
  activeLen: number,
  nSamples: number,
  wStart: number,
): boolean {
  const wEnd = wStart + FFT_SIZE;
  if (activeLen === 0) return true;
  if (wStart >= activeLen && wEnd <= nSamples) return true;
  if (wStart >= activeLen && wEnd > nSamples) {
    // Right reflection maps [nSamples .. wEnd-1] back to [maxIndex - overflow .. maxIndex - 1].
    const maxOverflow = wEnd - nSamples;
    return activeLen <= nSamples - 1 - maxOverflow;
  }
  return false;
}

function computeWhisperLogMelFeaturesInternal(
  audio: Float32Array,
  compiled: CompiledMelFilters,
  options?: WhisperLogMelOptions,
): Float32Array {
  const nFft = options?.nFft ?? DEFAULT_N_FFT;
  const hopLength = options?.hopLength ?? DEFAULT_HOP_LENGTH;
  const nSamples = options?.nSamples ?? DEFAULT_N_SAMPLES;
  const nbMaxFrames = options?.nbMaxFrames ?? DEFAULT_NB_MAX_FRAMES;

  if (nFft !== FFT_SIZE) {
    throw new RangeError(`Unsupported Whisper nFft=${nFft}; expected ${FFT_SIZE}`);
  }
  if (!Number.isInteger(hopLength) || hopLength <= 0) {
    throw new RangeError(`Invalid Whisper hopLength=${hopLength}`);
  }
  if (!Number.isInteger(nSamples) || nSamples < FFT_SIZE) {
    throw new RangeError(`Invalid Whisper nSamples=${nSamples}`);
  }
  if (!Number.isInteger(nbMaxFrames) || nbMaxFrames <= 0) {
    throw new RangeError(`Invalid Whisper nbMaxFrames=${nbMaxFrames}`);
  }

  const { nMels, nFreqBins, weights, starts, ends } = compiled;
  const padding = FFT_SIZE >>> 1;
  const paddedLength = nSamples + 2 * padding;
  const totalFrames = Math.min(
    Math.floor(1 + Math.floor((paddedLength - FFT_SIZE) / hopLength)),
    Math.floor(nSamples / hopLength),
    nbMaxFrames,
  );
  const activeLen = Math.min(audio.length, nSamples);
  const out = new Float32Array(nMels * nbMaxFrames);
  const silentFlags = new Uint8Array(totalFrames);

  let logMax = LOG10_MEL_FLOOR;
  for (let frameIdx = 0; frameIdx < totalFrames; frameIdx += 1) {
    const wStart = frameIdx * hopLength - padding;
    if (isFrameStrictlyZero(activeLen, nSamples, wStart)) {
      silentFlags[frameIdx] = 1;
      continue;
    }

    fillFrameSamples(audio, activeLen, nSamples, wStart, SCRATCH_FRAME);
    forwardRealFft400Power(SCRATCH_FRAME, SCRATCH_POWER);

    for (let m = 0; m < nMels; m += 1) {
      const rowOffset = m * nFreqBins;
      const start = starts[m]!;
      const end = ends[m]!;
      let sum = 0;
      for (let k = start; k < end; k += 1) {
        sum += weights[rowOffset + k]! * SCRATCH_POWER[k]!;
      }
      const logVal = Math.log10(sum > MEL_FLOOR ? sum : MEL_FLOOR);
      out[m * nbMaxFrames + frameIdx] = logVal;
      if (logVal > logMax) logMax = logVal;
    }
  }

  const threshold = logMax - MAX_NORM_DYNAMIC_RANGE;
  const silentNormalized = (Math.max(LOG10_MEL_FLOOR, threshold) + LOG_NORM_OFFSET) / LOG_NORM_SCALE;
  for (let frameIdx = 0; frameIdx < totalFrames; frameIdx += 1) {
    if (silentFlags[frameIdx] === 1) {
      for (let m = 0; m < nMels; m += 1) {
        out[m * nbMaxFrames + frameIdx] = silentNormalized;
      }
    } else {
      for (let m = 0; m < nMels; m += 1) {
        const idx = m * nbMaxFrames + frameIdx;
        const val = out[idx]!;
        out[idx] = ((val > threshold ? val : threshold) + LOG_NORM_OFFSET) / LOG_NORM_SCALE;
      }
    }
  }

  return out;
}

/** 计算与 stock WhisperFeatureExtractor 等价的 `[nMels, nbMaxFrames]` 行优先对数 Mel 频谱。 */
export function computeWhisperLogMelFeatures(
  audio: Float32Array,
  melFilters: Float32Array,
  options?: WhisperLogMelOptions,
): Float32Array {
  const nFft = options?.nFft ?? DEFAULT_N_FFT;
  const nFreqBins = (nFft >>> 1) + 1;
  const inferredMels = options?.nMels ?? Math.floor(melFilters.length / nFreqBins);
  if (!Number.isInteger(inferredMels) || inferredMels <= 0 || melFilters.length !== inferredMels * nFreqBins) {
    throw new RangeError(`Invalid melFilters length=${melFilters.length} for nMels=${inferredMels}, nFreqBins=${nFreqBins}`);
  }
  const compiled = compileMelFilters(melFilters, inferredMels, nFreqBins);
  return computeWhisperLogMelFeaturesInternal(audio, compiled, options);
}

function getCachedProcessorMeta(processor: unknown): CachedProcessorMeta | null {
  if (!processor || (typeof processor !== 'object' && typeof processor !== 'function')) return null;
  const cached = processorCache.get(processor);
  if (cached) return cached;

  const config = getFeatureExtractorConfig(processor);
  if (!config) return null;
  if (config.sampling_rate !== undefined && config.sampling_rate !== DEFAULT_SAMPLING_RATE) return null;

  const nFft = getPositiveInteger(config.n_fft, DEFAULT_N_FFT);
  if (nFft !== FFT_SIZE) return null;

  const melFilters = extractWhisperMelFilters(processor);
  if (!melFilters) return null;

  const nFreqBins = (nFft >>> 1) + 1;
  const nMels = getPositiveInteger(config.feature_size, Math.floor(melFilters.length / nFreqBins));
  if (nMels <= 0 || melFilters.length !== nMels * nFreqBins) return null;

  const hopLength = getPositiveInteger(config.hop_length, DEFAULT_HOP_LENGTH);
  const nSamples = getPositiveInteger(config.n_samples, DEFAULT_N_SAMPLES);
  const nbMaxFrames = getPositiveInteger(config.nb_max_frames, DEFAULT_NB_MAX_FRAMES);
  const meta: CachedProcessorMeta = {
    melFilters,
    nFft,
    hopLength,
    nSamples,
    nMels,
    nbMaxFrames,
    compiled: compileMelFilters(melFilters, nMels, nFreqBins),
  };
  processorCache.set(processor, meta);
  return meta;
}

/**
 * 为 Whisper 音频窗直接构造 `[1, nMels, nbMaxFrames]` `input_features` Tensor。
 * 滤波器或配置不兼容时返回 null，调用方应回退默认 `processor(audio)`。
 */
export function computeWhisperInputFeaturesTensor<T>(
  audio: Float32Array,
  processor: unknown,
  TensorCtor: new (type: 'float32', data: Float32Array, dims: number[]) => T,
): T | null {
  const meta = getCachedProcessorMeta(processor);
  if (!meta) return null;
  const data = computeWhisperLogMelFeaturesInternal(audio, meta.compiled, meta);
  return new TensorCtor('float32', data, [1, meta.nMels, meta.nbMaxFrames]);
}
