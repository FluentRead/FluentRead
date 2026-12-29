/**
 * @file src/features/video-subtitle/offscreen/senseVoiceRunner.ts
 * 文件职责：直接基于 onnxruntime-web WASM 运行 SenseVoice Small（int8）语音识别模型，输出文本、语种与 60 ms 词级时间戳。
 * 主要内容：从 model.int8.onnx 尾部 64 KB 解析 ONNX metadata_props（neg_mean/inv_stddev/LFR 与语种/ITN ID）；解析 tokens.txt；纯 JS 提取 80 维 Kaldi Fbank（DC 去均值、0.97 预加重、400 点 Hamming、512 点基-2 FFT、20–8000 Hz Mel、LFR-6 与 CMVN）；严格在 try/finally 中释放输入/输出张量；执行贪婪 CTC 去重、剥离控制标签并输出 SentencePiece 词级时间戳与分句片段。
 * 模块边界：仅负责 SenseVoice 资产加载、特征提取、推理与 CTC 解码，不加载 Whisper/Transformers.js，也不管理 Worker 生命周期；支持完整依赖注入以便单元测试脱离网络与 WASM 运行。
 */
import type {VideoTranscriptionSegment, VideoTranscriptionWordTiming} from '@/src/core/messaging/video';
import {localHighThroughputWasmThreads} from '@/src/shared/onnx/resources';
import {
  configureOnnxWasmBackend,
  resolveOnnxWasmAssetPaths,
  type OnnxWasmBackend,
} from '@/src/shared/onnx/wasmBinary';
import {resolveExtensionAssetUrl} from '@/src/shared/onnx/workerHelpers';
import {VIDEO_AI_SENSEVOICE_MODEL_REVISION} from '../modelFiles';
import {createVideoAiModelCache} from './modelCache';

export const SENSEVOICE_MODEL_ID = 'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17';
export const SENSEVOICE_MODEL_REVISION = VIDEO_AI_SENSEVOICE_MODEL_REVISION;
export const SENSEVOICE_MODEL_FILE = 'model.int8.onnx';
export const SENSEVOICE_TOKENS_FILE = 'tokens.txt';
export const SENSEVOICE_MODEL_URL = `https://huggingface.co/${SENSEVOICE_MODEL_ID}/resolve/${SENSEVOICE_MODEL_REVISION}/${SENSEVOICE_MODEL_FILE}`;
export const SENSEVOICE_TOKENS_URL = `https://huggingface.co/${SENSEVOICE_MODEL_ID}/resolve/${SENSEVOICE_MODEL_REVISION}/${SENSEVOICE_TOKENS_FILE}`;

export const SENSEVOICE_SAMPLE_RATE = 16_000;
export const SENSEVOICE_NUM_MEL_BINS = 80;
export const SENSEVOICE_DEFAULT_LFR_WINDOW_SIZE = 7;
export const SENSEVOICE_DEFAULT_LFR_WINDOW_SHIFT = 6;
export const SENSEVOICE_FRAME_LENGTH_SAMPLES = 400;
export const SENSEVOICE_FRAME_SHIFT_SAMPLES = 160;
export const SENSEVOICE_FFT_SIZE = 512;
export const SENSEVOICE_PREFIX_CONTROL_FRAMES = 4;

const METADATA_TAIL_BYTES = 65_536;
const PRE_EMPHASIS_COEFF = 0.97;
const LOG_MEL_FLOOR = 1e-10;
const PCM16_SCALE = 32_768.0;
const UNSPACED_SCRIPTS = '\\p{sc=Han}\\p{sc=Hiragana}\\p{sc=Katakana}\\p{sc=Thai}\\p{sc=Lao}\\p{sc=Khmer}\\p{sc=Myanmar}';
const UNSPACED_CHAR_PATTERN = new RegExp(`^[${UNSPACED_SCRIPTS}]\\p{M}*$`, 'u');
const UNSPACED_RUN_PATTERN = new RegExp(`[${UNSPACED_SCRIPTS}]\\p{M}*|[^${UNSPACED_SCRIPTS}]+`, 'gu');
const WORD_CHAR_PATTERN = /[\p{L}\p{N}]/u;
const PUNCT_ONLY_PATTERN = /^[\p{P}\p{S}]+$/u;
const OPENING_PUNCTUATION_PATTERN = /[\p{Ps}\p{Pi}]+$/u;
const CONTROL_TAG_PATTERN = /^<\|([^|]+)\|>$/u;
const SENTENCE_END_PATTERN = /[.!?。！？]["'”’」』）)]*$/u;
const SUPPORTED_TAG_LANGUAGES = new Set(['zh', 'en', 'ja', 'ko', 'yue']);
const UTF8_DECODER = new TextDecoder('utf-8', {fatal: true});

export interface SenseVoiceLanguageIds {
  readonly auto: number;
  readonly zh: number;
  readonly en: number;
  readonly yue: number;
  readonly ja: number;
  readonly ko: number;
}

export interface SenseVoiceMetadata {
  readonly negMean: Float32Array;
  readonly invStd: Float32Array;
  readonly lfrWindowSize: number;
  readonly lfrWindowShift: number;
  readonly langIds: SenseVoiceLanguageIds;
  readonly withItn: number;
}

export interface SenseVoiceFeatures {
  readonly features: Float32Array;
  readonly frames: number;
  readonly featureDim: number;
}

export interface SenseVoiceDecodeResult {
  readonly text: string;
  readonly detectedLanguage?: string;
  readonly words: VideoTranscriptionWordTiming[];
  readonly segments: VideoTranscriptionSegment[];
}

export interface SenseVoiceTranscribeResult extends SenseVoiceDecodeResult {
  readonly audioDurationMs: number;
  readonly inferenceMs: number;
  readonly threads: number;
}

export interface SenseVoiceTensorLike {
  readonly data: ArrayLike<number | bigint>;
  readonly dims?: readonly number[];
  readonly type?: string;
  dispose?(): void;
}

export interface SenseVoiceInferenceSessionLike {
  run(feeds: Record<string, SenseVoiceTensorLike>): Promise<Record<string, SenseVoiceTensorLike>>;
  release?(): Promise<void> | void;
}

export interface SenseVoiceOrtLike {
  readonly env: {wasm: OnnxWasmBackend};
  readonly Tensor: new (
    type: 'float32' | 'int32',
    data: Float32Array | Int32Array,
    dims: readonly number[],
  ) => SenseVoiceTensorLike;
  readonly InferenceSession: {
    create(
      modelBytes: Uint8Array,
      options?: Record<string, unknown>,
    ): Promise<SenseVoiceInferenceSessionLike>;
  };
}

export interface SenseVoiceCachePort {
  match(request: string): Promise<Response | undefined>;
}

export interface SenseVoiceSessionOptions {
  readonly modelBytes?: Uint8Array;
  readonly tokensText?: string;
  readonly cache?: SenseVoiceCachePort;
  readonly ort?: SenseVoiceOrtLike;
  readonly createSession?: (
    modelBytes: Uint8Array,
    options: Record<string, unknown>,
  ) => Promise<SenseVoiceInferenceSessionLike>;
  readonly resolveWasmPaths?: () => {mjs: string; wasm: string};
  readonly numThreads?: number;
}

export interface SenseVoiceSession {
  readonly metadata: SenseVoiceMetadata;
  readonly vocabSize: number;
  readonly threads: number;
  transcribe(pcm16k: Float32Array, sourceLanguage?: string): Promise<SenseVoiceTranscribeResult>;
  dispose(): Promise<void>;
}

function readVarint(bytes: Uint8Array, offset: number, limit: number): {value: number; next: number} | null {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < limit) {
    const byte = bytes[pos]!;
    pos += 1;
    result += (byte & 0x7f) * (2 ** shift);
    if ((byte & 0x80) === 0) return {value: result, next: pos};
    shift += 7;
    if (shift >= 35) return null;
  }
  return null;
}

function decodeStringStringEntry(
  bytes: Uint8Array,
  start: number,
  end: number,
): {key: string; value: string} | null {
  let pos = start;
  let key: string | null = null;
  let value = '';
  while (pos < end) {
    const tag = bytes[pos]!;
    pos += 1;
    if (tag !== 0x0a && tag !== 0x12) return null;
    const len = readVarint(bytes, pos, end);
    if (!len || len.next + len.value > end) return null;
    let decoded: string;
    try {
      decoded = UTF8_DECODER.decode(bytes.subarray(len.next, len.next + len.value));
    } catch {
      return null;
    }
    if (tag === 0x0a) key = decoded;
    else value = decoded;
    pos = len.next + len.value;
  }
  return key ? {key, value} : null;
}

function parseIntProp(props: ReadonlyMap<string, string>, name: string, fallback: number, min: number): number {
  const raw = props.get(name);
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!/^-?\d+$/u.test(trimmed)) {
    throw new Error(`SenseVoice 模型元数据字段 ${name} 无效：${raw}`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min) {
    throw new Error(`SenseVoice 模型元数据字段 ${name} 超出范围：${raw}`);
  }
  return value;
}

function parseFloatVectorProp(props: ReadonlyMap<string, string>, name: string, expectedLength: number): Float32Array {
  const raw = props.get(name);
  if (!raw) throw new Error(`SenseVoice 模型缺少必要元数据字段：${name}`);
  const parts = raw.split(',');
  if (parts.length !== expectedLength) {
    throw new Error(`SenseVoice 模型元数据 ${name} 长度无效：期望 ${expectedLength}，实际 ${parts.length}`);
  }
  const vector = new Float32Array(expectedLength);
  for (let i = 0; i < expectedLength; i += 1) {
    const token = parts[i]!.trim();
    if (!token) throw new Error(`SenseVoice 模型元数据 ${name} 在索引 ${i} 处为空`);
    const num = Number(token);
    if (!Number.isFinite(num)) {
      throw new Error(`SenseVoice 模型元数据 ${name} 在索引 ${i} 处非有限值：${token}`);
    }
    vector[i] = num;
  }
  return vector;
}

function writeVarint(value: number): Uint8Array {
  const out: number[] = [];
  let v = value;
  do {
    const byte = v % 128;
    v = Math.floor(v / 128);
    out.push(v > 0 ? byte | 0x80 : byte);
  } while (v > 0);
  return Uint8Array.from(out);
}

function encodeField(fieldNumber: number, wireType: number, payload: Uint8Array): Uint8Array {
  const tag = writeVarint((fieldNumber << 3) | wireType);
  if (wireType === 2) {
    const len = writeVarint(payload.byteLength);
    const out = new Uint8Array(tag.byteLength + len.byteLength + payload.byteLength);
    out.set(tag, 0);
    out.set(len, tag.byteLength);
    out.set(payload, tag.byteLength + len.byteLength);
    return out;
  }
  const out = new Uint8Array(tag.byteLength + payload.byteLength);
  out.set(tag, 0);
  out.set(payload, tag.byteLength);
  return out;
}

function encodeStringField(fieldNumber: number, text: string): Uint8Array {
  return encodeField(fieldNumber, 2, new TextEncoder().encode(text));
}

function encodeIntField(fieldNumber: number, value: number): Uint8Array {
  return encodeField(fieldNumber, 0, writeVarint(value));
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

interface ProtoFieldSlice {
  readonly number: number;
  readonly wire: number;
  readonly start: number;
  readonly keyEnd: number;
  readonly body: number;
  readonly end: number;
}

function scanProtoFields(bytes: Uint8Array, start: number, end: number): ProtoFieldSlice[] | null {
  const out: ProtoFieldSlice[] = [];
  let pos = start;
  while (pos < end) {
    const fieldStart = pos;
    const key = readVarint(bytes, pos, end);
    if (!key || key.value === 0) return null;
    const number = key.value >>> 3;
    const wire = key.value & 7;
    if (number === 0) return null;
    const keyEnd = key.next;
    pos = keyEnd;
    let body = keyEnd;
    if (wire === 2) {
      const len = readVarint(bytes, pos, end);
      if (!len || len.next + len.value > end) return null;
      body = len.next;
      pos = len.next + len.value;
    } else if (wire === 0) {
      let ok = false;
      for (let i = 0; i < 10 && pos < end; i += 1) {
        const b = bytes[pos++]!;
        if ((b & 0x80) === 0) { ok = true; break; }
      }
      if (!ok) return null;
    } else if (wire === 1) {
      pos += 8;
    } else if (wire === 5) {
      pos += 4;
    } else {
      return null;
    }
    if (pos > end) return null;
    out.push({number, wire, start: fieldStart, keyEnd, body, end: pos});
  }
  return out;
}

function readValueInfoName(bytes: Uint8Array, field: ProtoFieldSlice): string | null {
  const sub = scanProtoFields(bytes, field.body, field.end);
  if (!sub) return null;
  const nameField = sub.find(f => f.number === 1 && f.wire === 2);
  if (!nameField) return null;
  return UTF8_DECODER.decode(bytes.subarray(nameField.body, nameField.end));
}

function readOpsetVersion(bytes: Uint8Array, modelFields: readonly ProtoFieldSlice[]): number | null {
  let defaultVersion: number | null = null;
  for (const field of modelFields) {
    if (field.number !== 8 || field.wire !== 2) continue;
    const sub = scanProtoFields(bytes, field.body, field.end);
    if (!sub) return null;
    const domainField = sub.find(f => f.number === 1 && f.wire === 2);
    const domain = domainField ? UTF8_DECODER.decode(bytes.subarray(domainField.body, domainField.end)) : '';
    if (domain !== '' && domain !== 'ai.onnx') continue;
    const versionField = sub.find(f => f.number === 2 && f.wire === 0);
    if (!versionField) return null;
    const parsed = readVarint(bytes, versionField.body, versionField.end);
    if (!parsed) return null;
    defaultVersion = parsed.value;
  }
  return defaultVersion;
}

const SENSEVOICE_ARGMAX_OUTPUT_NAME = '__fr_sv_argmax';
const INT64_MINUS_ONE = Uint8Array.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]);

/**
 * 在内存中向合法 ONNX SenseVoice 图尾部追加 ArgMax(axis=-1, keepdims=0)，
 * 将 WASM->JS logits 传输从 ~50 MB 降至 ~2 KB；结构或 opset 不符时安全回退原图。
 */
export function appendSenseVoiceArgMaxNode(modelBytes: Uint8Array): {bytes: Uint8Array; appended: boolean} {
  const modelFields = scanProtoFields(modelBytes, 0, modelBytes.byteLength);
  if (!modelFields) return {bytes: modelBytes, appended: false};
  const opset = readOpsetVersion(modelBytes, modelFields);
  if (opset === null || opset < 11) return {bytes: modelBytes, appended: false};
  const graphs = modelFields.filter(f => f.number === 7 && f.wire === 2);
  if (graphs.length !== 1) return {bytes: modelBytes, appended: false};
  const graph = graphs[0]!;
  const graphMembers = scanProtoFields(modelBytes, graph.body, graph.end);
  if (!graphMembers) return {bytes: modelBytes, appended: false};

  const outputs = graphMembers.filter(f => f.number === 12 && f.wire === 2);
  if (outputs.length !== 1) return {bytes: modelBytes, appended: false};
  const logitsOutput = outputs[0]!;
  const logitsName = readValueInfoName(modelBytes, logitsOutput);
  if (!logitsName || logitsName !== 'logits') return {bytes: modelBytes, appended: false};

  const axisAttr = concatBytes([
    encodeStringField(1, 'axis'),
    encodeField(3, 0, INT64_MINUS_ONE),
    encodeIntField(20, 2),
  ]);
  const keepdimsAttr = concatBytes([
    encodeStringField(1, 'keepdims'),
    encodeIntField(3, 0),
    encodeIntField(20, 2),
  ]);
  const argMaxNode = encodeField(1, 2, concatBytes([
    encodeStringField(1, logitsName),
    encodeStringField(2, SENSEVOICE_ARGMAX_OUTPUT_NAME),
    encodeStringField(3, '__fr_sv_argmax_node'),
    encodeStringField(4, 'ArgMax'),
    encodeField(5, 2, axisAttr),
    encodeField(5, 2, keepdimsAttr),
  ]));
  const argMaxOutput = encodeField(12, 2, concatBytes([
    encodeStringField(1, SENSEVOICE_ARGMAX_OUTPUT_NAME),
    encodeField(2, 2, encodeField(1, 2, encodeIntField(1, 7))),
  ]));

  const graphParts: Uint8Array[] = [];
  for (const member of graphMembers) {
    if (member === logitsOutput) {
      graphParts.push(argMaxOutput);
    } else {
      graphParts.push(modelBytes.subarray(member.start, member.end));
    }
  }
  graphParts.push(argMaxNode);
  const newGraphPayload = concatBytes(graphParts);
  const newGraphField = encodeField(7, 2, newGraphPayload);

  const output = concatBytes([
    modelBytes.subarray(0, graph.start),
    newGraphField,
    modelBytes.subarray(graph.end),
  ]);
  return {bytes: output, appended: true};
}

/** 扫描 ONNX ModelProto 尾部 64 KB 提取 metadata_props（field 14, tag 0x72）。 */
export function parseSenseVoiceOnnxMetadata(modelBytes: Uint8Array): SenseVoiceMetadata {
  const tail = modelBytes.subarray(Math.max(0, modelBytes.byteLength - METADATA_TAIL_BYTES));
  const props = new Map<string, string>();
  let offset = 0;
  while (offset < tail.byteLength) {
    if (tail[offset] !== 0x72) {
      offset += 1;
      continue;
    }
    const entryLen = readVarint(tail, offset + 1, tail.byteLength);
    if (!entryLen || entryLen.value === 0 || entryLen.next + entryLen.value > tail.byteLength) {
      offset += 1;
      continue;
    }
    const entryEnd = entryLen.next + entryLen.value;
    const entry = decodeStringStringEntry(tail, entryLen.next, entryEnd);
    if (!entry) {
      offset += 1;
      continue;
    }
    props.set(entry.key, entry.value);
    offset = entryEnd;
  }

  const lfrWindowSize = parseIntProp(props, 'lfr_window_size', SENSEVOICE_DEFAULT_LFR_WINDOW_SIZE, 1);
  const lfrWindowShift = parseIntProp(props, 'lfr_window_shift', SENSEVOICE_DEFAULT_LFR_WINDOW_SHIFT, 1);
  const expectedDim = lfrWindowSize * SENSEVOICE_NUM_MEL_BINS;
  const negMean = parseFloatVectorProp(props, 'neg_mean', expectedDim);
  const invStd = parseFloatVectorProp(props, 'inv_stddev', expectedDim);

  return {
    negMean,
    invStd,
    lfrWindowSize,
    lfrWindowShift,
    langIds: {
      auto: parseIntProp(props, 'lang_auto', 0, 0),
      zh: parseIntProp(props, 'lang_zh', 3, 0),
      en: parseIntProp(props, 'lang_en', 4, 0),
      yue: parseIntProp(props, 'lang_yue', 7, 0),
      ja: parseIntProp(props, 'lang_ja', 11, 0),
      ko: parseIntProp(props, 'lang_ko', 12, 0),
    },
    withItn: parseIntProp(props, 'with_itn', 14, 0),
  };
}

/** 按 `lastIndexOf(' ')` 解析 sherpa-onnx `tokens.txt` 词表（每行 `token id`）。 */
export function parseSenseVoiceTokens(tokensText: string): string[] {
  const tokens: string[] = [];
  for (const rawLine of tokensText.split(/\r?\n/u)) {
    const line = rawLine.trimEnd();
    const sep = line.lastIndexOf(' ');
    if (sep <= 0) continue;
    const idText = line.slice(sep + 1);
    if (!/^\d+$/u.test(idText)) continue;
    const id = Number(idText);
    if (!Number.isSafeInteger(id)) continue;
    tokens[id] = line.slice(0, sep);
  }
  return tokens;
}

/** 将显式源语言映射到 SenseVoice ONNX `language` token ID。 */
export function resolveSenseVoiceLanguageId(sourceLanguage: string | undefined, metadata: SenseVoiceMetadata): number {
  if (!sourceLanguage) return metadata.langIds.auto;
  const normalized = sourceLanguage.trim().toLowerCase();
  if (!normalized || normalized === 'auto' || normalized === 'automatic') return metadata.langIds.auto;
  if (normalized === 'yue' || normalized.startsWith('yue-') || normalized.startsWith('yue_') || normalized.startsWith('zh-yue') || normalized.startsWith('zh_yue')) {
    return metadata.langIds.yue;
  }
  const primary = normalized.split(/[-_]/u, 1)[0]!;
  if (primary === 'zh') return metadata.langIds.zh;
  if (primary === 'en') return metadata.langIds.en;
  if (primary === 'ja') return metadata.langIds.ja;
  if (primary === 'ko') return metadata.langIds.ko;
  return metadata.langIds.auto;
}

// 预计算 400 点 Hamming 窗、256 点复数 FFT 旋转表（供 512 点实数 FFT 复用）与 80 通道 Kaldi Mel 滤波器（20–8000 Hz）。
// 使用 Float64Array 避免 V8 TurboFan 在蝶形运算内层循环中频繁执行 Float32<->Float64 转换。
const HAMMING_400 = new Float64Array(SENSEVOICE_FRAME_LENGTH_SAMPLES);
for (let i = 0; i < SENSEVOICE_FRAME_LENGTH_SAMPLES; i += 1) {
  HAMMING_400[i] = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (SENSEVOICE_FRAME_LENGTH_SAMPLES - 1));
}

const RFFT_HALF = SENSEVOICE_FFT_SIZE / 2; // 256
const RFFT_LOG2 = 8; // 2^8 = 256
const RFFT_BIT_REV = new Uint16Array(RFFT_HALF);
for (let i = 0; i < RFFT_HALF; i += 1) {
  let rev = 0;
  let value = i;
  for (let bit = 0; bit < RFFT_LOG2; bit += 1) {
    rev = (rev << 1) | (value & 1);
    value >>= 1;
  }
  RFFT_BIT_REV[i] = rev;
}

const NUM_FFT_HALF_BINS = SENSEVOICE_FFT_SIZE / 2;
const RFFT_COS = new Float64Array(RFFT_HALF);
const RFFT_SIN = new Float64Array(RFFT_HALF);
for (let k = 0; k < RFFT_HALF; k += 1) {
  const angle = (-2 * Math.PI * k) / RFFT_HALF;
  RFFT_COS[k] = Math.cos(angle);
  RFFT_SIN[k] = Math.sin(angle);
}

const FFT_COS = new Float64Array(NUM_FFT_HALF_BINS);
const FFT_SIN = new Float64Array(NUM_FFT_HALF_BINS);
for (let k = 0; k < NUM_FFT_HALF_BINS; k += 1) {
  const angle = (-2 * Math.PI * k) / SENSEVOICE_FFT_SIZE;
  FFT_COS[k] = Math.cos(angle);
  FFT_SIN[k] = Math.sin(angle);
}

// 模块级 Float64 复用工作区，消除每帧/每次提取的堆分配与 Float32 转换开销。
const SCRATCH_REAL_256 = new Float64Array(RFFT_HALF);
const SCRATCH_IMAG_256 = new Float64Array(RFFT_HALF);
const SCRATCH_POWER_256 = new Float64Array(NUM_FFT_HALF_BINS);
const SCRATCH_FRAME_512 = new Float64Array(SENSEVOICE_FFT_SIZE);

interface SparseMelBin {
  readonly start: number;
  readonly weights: Float64Array;
}

function hzToMel(freq: number): number {
  return 1127 * Math.log(1 + freq / 700);
}

const MEL_FILTERS: readonly SparseMelBin[] = (() => {
  const melLow = hzToMel(20);
  const melHigh = hzToMel(8_000);
  const melDelta = (melHigh - melLow) / (SENSEVOICE_NUM_MEL_BINS + 1);
  const binWidth = SENSEVOICE_SAMPLE_RATE / SENSEVOICE_FFT_SIZE;
  const bins: SparseMelBin[] = [];
  for (let b = 0; b < SENSEVOICE_NUM_MEL_BINS; b += 1) {
    const leftMel = melLow + b * melDelta;
    const centerMel = melLow + (b + 1) * melDelta;
    const rightMel = melLow + (b + 2) * melDelta;
    let start = -1;
    const weights: number[] = [];
    for (let k = 0; k < NUM_FFT_HALF_BINS; k += 1) {
      const mel = hzToMel(k * binWidth);
      if (mel <= leftMel || mel >= rightMel) continue;
      if (start < 0) start = k;
      const weight = mel <= centerMel
        ? (mel - leftMel) / (centerMel - leftMel)
        : (rightMel - mel) / (rightMel - centerMel);
      weights.push(weight);
    }
    bins.push({start, weights: Float64Array.from(weights)});
  }
  return bins;
})();

function rfft512PowerInPlace(frame512: Float64Array, powerOut: Float64Array): void {
  const real = SCRATCH_REAL_256;
  const imag = SCRATCH_IMAG_256;
  const bitRev = RFFT_BIT_REV;
  for (let i = 0; i < RFFT_HALF; i += 1) {
    const src = bitRev[i]! << 1;
    real[i] = frame512[src]!;
    imag[i] = frame512[src + 1]!;
  }
  const rfftCos = RFFT_COS;
  const rfftSin = RFFT_SIN;
  for (let size = 2; size <= RFFT_HALF; size <<= 1) {
    const half = size >> 1;
    const step = RFFT_HALF / size;
    for (let start = 0; start < RFFT_HALF; start += size) {
      for (let k = 0; k < half; k += 1) {
        const twIdx = k * step;
        const wr = rfftCos[twIdx]!;
        const wi = rfftSin[twIdx]!;
        const evenIdx = start + k;
        const oddIdx = evenIdx + half;
        const oRe = real[oddIdx]!;
        const oIm = imag[oddIdx]!;
        const tr = wr * oRe - wi * oIm;
        const ti = wr * oIm + wi * oRe;
        const eRe = real[evenIdx]!;
        const eIm = imag[evenIdx]!;
        real[oddIdx] = eRe - tr;
        imag[oddIdx] = eIm - ti;
        real[evenIdx] = eRe + tr;
        imag[evenIdx] = eIm + ti;
      }
    }
  }
  const dcRe = real[0]! + imag[0]!;
  powerOut[0] = dcRe * dcRe;
  const fftCos = FFT_COS;
  const fftSin = FFT_SIN;
  for (let k = 1; k < NUM_FFT_HALF_BINS; k += 1) {
    const mk = RFFT_HALF - k;
    const rK = real[k]!;
    const iK = imag[k]!;
    const rM = real[mk]!;
    const iM = imag[mk]!;
    const eRe = 0.5 * (rK + rM);
    const eIm = 0.5 * (iK - iM);
    const oRe = 0.5 * (iK + iM);
    const oIm = -0.5 * (rK - rM);
    const wr = fftCos[k]!;
    const wi = fftSin[k]!;
    const xRe = eRe + wr * oRe - wi * oIm;
    const xIm = eIm + wr * oIm + wi * oRe;
    powerOut[k] = xRe * xRe + xIm * xIm;
  }
}

/** 提取 80 维 Kaldi Fbank 并执行 LFR-6 堆叠与 CMVN 归一化，返回 [frames, featureDim] 扁平特征。 */
export function extractSenseVoiceFeatures(pcm16k: Float32Array, metadata: SenseVoiceMetadata): SenseVoiceFeatures {
  const m = metadata.lfrWindowSize;
  const n = metadata.lfrWindowShift;
  const featureDim = m * SENSEVOICE_NUM_MEL_BINS;
  if (pcm16k.length < SENSEVOICE_FRAME_LENGTH_SAMPLES) {
    return {features: new Float32Array(0), frames: 0, featureDim};
  }

  const numFbankFrames = 1 + Math.floor((pcm16k.length - SENSEVOICE_FRAME_LENGTH_SAMPLES) / SENSEVOICE_FRAME_SHIFT_SAMPLES);
  const fbank = new Float32Array(numFbankFrames * SENSEVOICE_NUM_MEL_BINS);

  for (let t = 0; t < numFbankFrames; t += 1) {
    const offset = t * SENSEVOICE_FRAME_SHIFT_SAMPLES;
    let sum = 0;
    for (let i = 0; i < SENSEVOICE_FRAME_LENGTH_SAMPLES; i += 1) {
      sum += pcm16k[offset + i]! * PCM16_SCALE;
    }
    const mean = sum / SENSEVOICE_FRAME_LENGTH_SAMPLES;

    SCRATCH_FRAME_512.fill(0, SENSEVOICE_FRAME_LENGTH_SAMPLES);
    const x0 = pcm16k[offset]! * PCM16_SCALE - mean;
    SCRATCH_FRAME_512[0] = x0 * (1 - PRE_EMPHASIS_COEFF) * HAMMING_400[0]!;
    let xPrev = x0;
    for (let i = 1; i < SENSEVOICE_FRAME_LENGTH_SAMPLES; i += 1) {
      const xi = pcm16k[offset + i]! * PCM16_SCALE - mean;
      SCRATCH_FRAME_512[i] = (xi - PRE_EMPHASIS_COEFF * xPrev) * HAMMING_400[i]!;
      xPrev = xi;
    }

    rfft512PowerInPlace(SCRATCH_FRAME_512, SCRATCH_POWER_256);

    const outOffset = t * SENSEVOICE_NUM_MEL_BINS;
    for (let b = 0; b < SENSEVOICE_NUM_MEL_BINS; b += 1) {
      const bin = MEL_FILTERS[b]!;
      let energy = 0;
      for (let j = 0; j < bin.weights.length; j += 1) {
        energy += bin.weights[j]! * SCRATCH_POWER_256[bin.start + j]!;
      }
      fbank[outOffset + b] = Math.log(Math.max(energy, LOG_MEL_FLOOR));
    }
  }

  const padLeft = Math.floor((m - 1) / 2);
  const lfrFrames = Math.ceil(numFbankFrames / n);
  const features = new Float32Array(lfrFrames * featureDim);
  for (let t = 0; t < lfrFrames; t += 1) {
    const outBase = t * featureDim;
    for (let w = 0; w < m; w += 1) {
      const rawIdx = t * n + w - padLeft;
      const srcIdx = rawIdx < 0 ? 0 : rawIdx >= numFbankFrames ? numFbankFrames - 1 : rawIdx;
      const srcOff = srcIdx * SENSEVOICE_NUM_MEL_BINS;
      const dimOff = w * SENSEVOICE_NUM_MEL_BINS;
      for (let d = 0; d < SENSEVOICE_NUM_MEL_BINS; d += 1) {
        const dim = dimOff + d;
        features[outBase + dim] = (fbank[srcOff + d]! + metadata.negMean[dim]!) * metadata.invStd[dim]!;
      }
    }
  }
  return {features, frames: lfrFrames, featureDim};
}

interface RawWordToken {
  text: string;
  startFrame: number;
  endFrame: number;
  leadingSpace: boolean;
  closed: boolean;
}

function joinRawWords(words: readonly RawWordToken[]): string {
  let text = '';
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    if (i > 0 && word.leadingSpace) text += ' ';
    text += word.text;
  }
  return text;
}

function decodeSenseVoiceCollapsed(
  collapsed: ReadonlyArray<{id: number; startFrame: number; endFrame: number}>,
  tokens: readonly string[],
  options: {lfrWindowShift?: number; audioDurationMs: number},
): SenseVoiceDecodeResult {
  const lfrWindowShift = options.lfrWindowShift ?? SENSEVOICE_DEFAULT_LFR_WINDOW_SHIFT;
  const maxMs = Number.isFinite(options.audioDurationMs) ? Math.max(0, Math.round(options.audioDurationMs)) : 0;

  let detectedLanguage: string | undefined;
  const rawWords: RawWordToken[] = [];
  let pendingBoundary = false;
  let leadingPunct = '';
  let leadingPunctStart = 0;
  let leadingPunctEnd = 0;
  let leadingPunctBoundary = false;

  const pushPiece = (piece: string, startFrame: number, endFrame: number, isBoundary: boolean) => {
    const previous = rawWords[rawWords.length - 1];
    if (PUNCT_ONLY_PATTERN.test(piece) && !WORD_CHAR_PATTERN.test(piece)) {
      const opening = piece.match(OPENING_PUNCTUATION_PATTERN)?.[0] || '';
      const closing = piece.slice(0, piece.length - opening.length);
      if (closing && previous) {
        previous.text += closing;
        previous.endFrame = Math.max(previous.endFrame, endFrame);
        previous.closed = true;
      } else if (closing) {
        if (!leadingPunct) {
          leadingPunctStart = startFrame;
          leadingPunctBoundary = isBoundary;
        }
        leadingPunct += closing;
        leadingPunctEnd = Math.max(leadingPunctEnd, endFrame);
      }
      if (opening) {
        if (!leadingPunct) {
          leadingPunctStart = closing && previous ? endFrame : startFrame;
          leadingPunctBoundary = closing ? false : isBoundary;
        }
        leadingPunct += opening;
        leadingPunctEnd = Math.max(leadingPunctEnd, endFrame);
      }
      return;
    }
    const isUnspaced = UNSPACED_CHAR_PATTERN.test(piece);
    if (!isUnspaced && !isBoundary && !leadingPunct && previous && !previous.closed) {
      previous.text += piece;
      previous.endFrame = Math.max(previous.endFrame, endFrame);
      return;
    }
    rawWords.push({
      text: leadingPunct + piece,
      startFrame: leadingPunct ? Math.min(leadingPunctStart, startFrame) : startFrame,
      endFrame,
      leadingSpace: leadingPunct ? (leadingPunctBoundary || isBoundary) : isBoundary,
      closed: isUnspaced,
    });
    leadingPunct = '';
    leadingPunctStart = 0;
    leadingPunctEnd = 0;
    leadingPunctBoundary = false;
  };

  for (const entry of collapsed) {
    const token = tokens[entry.id];
    if (!token) continue;
    const tagMatch = token.match(CONTROL_TAG_PATTERN);
    if (tagMatch) {
      const tag = tagMatch[1]!.toLowerCase();
      if (!detectedLanguage && SUPPORTED_TAG_LANGUAGES.has(tag)) detectedLanguage = tag;
      continue;
    }

    let body = token;
    if (body.startsWith('\u2581')) {
      pendingBoundary = true;
      body = body.slice(1);
      if (!body) continue;
    }

    const pieces = body.match(UNSPACED_RUN_PATTERN)!;
    const totalLen = Math.max(1, body.length);
    const frameSpan = Math.max(1, entry.endFrame - entry.startFrame);
    let cursor = 0;
    for (let i = 0; i < pieces.length; i += 1) {
      const piece = pieces[i]!;
      const pStart = entry.startFrame + (cursor / totalLen) * frameSpan;
      cursor += piece.length;
      const pEnd = entry.startFrame + (cursor / totalLen) * frameSpan;
      const isBoundary = i === 0 && pendingBoundary;
      if (i === 0) pendingBoundary = false;
      pushPiece(piece, pStart, pEnd, isBoundary);
    }
  }

  if (leadingPunct) {
    rawWords.push({
      text: leadingPunct,
      startFrame: leadingPunctStart,
      endFrame: leadingPunctEnd,
      leadingSpace: leadingPunctBoundary,
      closed: true,
    });
  }

  if (rawWords.length === 0) {
    return {
      text: '',
      ...(detectedLanguage ? {detectedLanguage} : {}),
      words: [],
      segments: [],
    };
  }

  const frameMs = lfrWindowShift * 10;
  let prevEndMs = 0;
  const words: VideoTranscriptionWordTiming[] = rawWords.map((raw) => {
    const rawStartMs = Math.round(Math.max(0, raw.startFrame - SENSEVOICE_PREFIX_CONTROL_FRAMES) * frameMs);
    const startMs = Math.min(maxMs, Math.max(prevEndMs, rawStartMs));
    const rawEndMs = Math.round(Math.max(0, raw.endFrame - SENSEVOICE_PREFIX_CONTROL_FRAMES) * frameMs);
    const endMs = Math.min(maxMs, Math.max(startMs, rawEndMs));
    prevEndMs = endMs;
    return {text: raw.text, startMs, endMs};
  });

  const segments: VideoTranscriptionSegment[] = [];
  let segStart = 0;
  for (let i = 0; i < rawWords.length; i += 1) {
    const isLast = i === rawWords.length - 1;
    if (!isLast && !SENTENCE_END_PATTERN.test(rawWords[i]!.text)) continue;
    const segWords = words.slice(segStart, i + 1);
    segments.push({
      startMs: segWords[0]!.startMs,
      endMs: segWords[segWords.length - 1]!.endMs,
      text: joinRawWords(rawWords.slice(segStart, i + 1)),
      words: segWords,
    });
    segStart = i + 1;
  }

  return {
    text: joinRawWords(rawWords),
    ...(detectedLanguage ? {detectedLanguage} : {}),
    words,
    segments,
  };
}

/** 贪婪 CTC 去重、剥离控制标签并生成原生 60 ms 词级时间戳与分句片段。 */
export function decodeSenseVoiceLogits(
  logitsData: ArrayLike<number>,
  numFrames: number,
  vocabSize: number,
  tokens: readonly string[],
  options: {lfrWindowShift?: number; audioDurationMs: number},
): SenseVoiceDecodeResult {
  if (numFrames <= 0 || vocabSize <= 0) {
    return {text: '', words: [], segments: []};
  }
  const collapsed: Array<{id: number; startFrame: number; endFrame: number}> = [];
  let prevId = -1;
  for (let t = 0; t < numFrames; t += 1) {
    const rowOffset = t * vocabSize;
    let bestId = 0;
    let bestScore = logitsData[rowOffset]!;
    for (let v = 1; v < vocabSize; v += 1) {
      const score = logitsData[rowOffset + v]!;
      if (score > bestScore) {
        bestScore = score;
        bestId = v;
      }
    }
    if (bestId === prevId) {
      if (bestId !== 0 && collapsed.length > 0) {
        collapsed[collapsed.length - 1]!.endFrame = t + 1;
      }
      continue;
    }
    prevId = bestId;
    if (bestId !== 0) {
      collapsed.push({id: bestId, startFrame: t, endFrame: t + 1});
    }
  }
  return decodeSenseVoiceCollapsed(collapsed, tokens, options);
}

/** 直接对 ONNX 图内 ArgMax(axis=-1) 输出的 token IDs 执行 CTC 去重与词级时间戳解码。 */
export function decodeSenseVoiceTokenIds(
  tokenIds: ArrayLike<number | bigint>,
  numFrames: number,
  tokens: readonly string[],
  options: {lfrWindowShift?: number; audioDurationMs: number},
): SenseVoiceDecodeResult {
  if (numFrames <= 0) {
    return {text: '', words: [], segments: []};
  }
  const collapsed: Array<{id: number; startFrame: number; endFrame: number}> = [];
  let prevId = -1;
  for (let t = 0; t < numFrames; t += 1) {
    const bestId = Number(tokenIds[t]!);
    if (bestId === prevId) {
      if (bestId !== 0 && collapsed.length > 0) {
        collapsed[collapsed.length - 1]!.endFrame = t + 1;
      }
      continue;
    }
    prevId = bestId;
    if (bestId !== 0) {
      collapsed.push({id: bestId, startFrame: t, endFrame: t + 1});
    }
  }
  return decodeSenseVoiceCollapsed(collapsed, tokens, options);
}

async function loadModelAssetsFromCache(cache?: SenseVoiceCachePort): Promise<{modelBytes: Uint8Array; tokensText: string}> {
  const activeCache = cache ?? (await createVideoAiModelCache()).cache;
  const [modelResp, tokensResp] = await Promise.all([
    activeCache.match(SENSEVOICE_MODEL_URL),
    activeCache.match(SENSEVOICE_TOKENS_URL),
  ]);
  if (!modelResp || !tokensResp) {
    void modelResp?.body?.cancel?.().catch(() => undefined);
    void tokensResp?.body?.cancel?.().catch(() => undefined);
    throw new Error('SenseVoice 模型缓存不完整，请先在设置页下载 SenseVoice Small');
  }
  const [modelBuf, tokensText] = await Promise.all([modelResp.arrayBuffer(), tokensResp.text()]);
  return {modelBytes: new Uint8Array(modelBuf), tokensText};
}

/** 创建 SenseVoice Small（int8）ONNX 推理会话，严格释放全部输入/输出张量。 */
export async function createSenseVoiceSession(options: SenseVoiceSessionOptions = {}): Promise<SenseVoiceSession> {
  const ort = options.ort ?? (await import('onnxruntime-web') as unknown as SenseVoiceOrtLike);
  let modelBytes = options.modelBytes;
  let tokensText = options.tokensText;
  if (!modelBytes || tokensText === undefined) {
    const assets = await loadModelAssetsFromCache(options.cache);
    modelBytes = modelBytes ?? assets.modelBytes;
    tokensText = tokensText ?? assets.tokensText;
  }

  const metadata = parseSenseVoiceOnnxMetadata(modelBytes);
  const tokens = parseSenseVoiceTokens(tokensText);
  if (tokens.length === 0) {
    throw new Error('SenseVoice tokens.txt 词表为空或格式无效');
  }

  const numThreads = options.numThreads ?? localHighThroughputWasmThreads();
  const sessionOptions: Record<string, unknown> = {
    executionProviders: ['wasm'],
    enableCpuMemArena: true,
    enableMemPattern: true,
    executionMode: 'sequential',
  };
  const optimized = appendSenseVoiceArgMaxNode(modelBytes);
  const candidateBytes = optimized.bytes;
  let session: SenseVoiceInferenceSessionLike;
  if (options.createSession) {
    session = await options.createSession(candidateBytes, sessionOptions);
  } else {
    ort.env.wasm.numThreads = numThreads;
    const wasmPaths = options.resolveWasmPaths
      ? options.resolveWasmPaths()
      : resolveOnnxWasmAssetPaths(path => resolveExtensionAssetUrl(path), {leadingSlash: true});
    configureOnnxWasmBackend(ort.env.wasm, wasmPaths);
    if (optimized.appended) {
      try {
        session = await ort.InferenceSession.create(candidateBytes, sessionOptions);
      } catch {
        // 个别运行环境不支持图尾 ArgMax 时安全回退原模型 logits 路径。
        session = await ort.InferenceSession.create(modelBytes, sessionOptions);
      }
    } else {
      session = await ort.InferenceSession.create(modelBytes, sessionOptions);
    }
  }

  let disposed = false;
  return {
    metadata,
    vocabSize: tokens.length,
    threads: numThreads,
    async transcribe(pcm16k: Float32Array, sourceLanguage?: string): Promise<SenseVoiceTranscribeResult> {
      if (disposed) {
        throw new Error('SenseVoice 会话已释放');
      }
      const audioDurationMs = Math.max(0, pcm16k.length / 16);
      const startedAt = performance.now();
      const extracted = extractSenseVoiceFeatures(pcm16k, metadata);
      if (extracted.frames === 0) {
        return {text: '', words: [], segments: [], audioDurationMs, inferenceMs: 0, threads: numThreads};
      }

      const langId = resolveSenseVoiceLanguageId(sourceLanguage, metadata);
      let x: SenseVoiceTensorLike | undefined;
      let xLength: SenseVoiceTensorLike | undefined;
      let language: SenseVoiceTensorLike | undefined;
      let textNorm: SenseVoiceTensorLike | undefined;
      let outputs: Record<string, SenseVoiceTensorLike> | undefined;
      try {
        x = new ort.Tensor('float32', extracted.features, [1, extracted.frames, extracted.featureDim]);
        xLength = new ort.Tensor('int32', Int32Array.from([extracted.frames]), [1]);
        language = new ort.Tensor('int32', Int32Array.from([langId]), [1]);
        textNorm = new ort.Tensor('int32', Int32Array.from([metadata.withItn]), [1]);
        outputs = await session.run({x, x_length: xLength, language, text_norm: textNorm});
        const argmaxTensor = outputs[SENSEVOICE_ARGMAX_OUTPUT_NAME];
        if (argmaxTensor) {
          const aDims = argmaxTensor.dims;
          const outFrames = aDims && aDims.length === 2 ? aDims[1]! : aDims && aDims.length === 1 ? aDims[0]! : argmaxTensor.data.length;
          const decoded = decodeSenseVoiceTokenIds(argmaxTensor.data, outFrames, tokens, {
            lfrWindowShift: metadata.lfrWindowShift,
            audioDurationMs,
          });
          return {
            ...decoded,
            audioDurationMs,
            inferenceMs: performance.now() - startedAt,
            threads: numThreads,
          };
        }
        const logits = outputs.logits ?? Object.values(outputs)[0];
        if (!logits) {
          throw new Error('SenseVoice 推理未返回 logits 张量');
        }
        const dims = logits.dims;
        if (!dims || (dims.length !== 2 && dims.length !== 3)) {
          throw new Error('SenseVoice logits 张量维度无效');
        }
        const outFrames = dims.length === 3 ? dims[1]! : dims[0]!;
        const vocabSize = dims.length === 3 ? dims[2]! : dims[1]!;
        const decoded = decodeSenseVoiceLogits(logits.data as ArrayLike<number>, outFrames, vocabSize, tokens, {
          lfrWindowShift: metadata.lfrWindowShift,
          audioDurationMs,
        });
        return {
          ...decoded,
          audioDurationMs,
          inferenceMs: performance.now() - startedAt,
          threads: numThreads,
        };
      } finally {
        try {
          if (outputs) {
            for (const tensor of Object.values(outputs)) {
              tensor?.dispose?.();
            }
          }
        } finally {
          x?.dispose?.();
          xLength?.dispose?.();
          language?.dispose?.();
          textNorm?.dispose?.();
        }
      }
    },
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      await session.release?.();
    },
  };
}
