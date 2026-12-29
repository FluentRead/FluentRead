/**
 * @file tests/videoSenseVoiceRunner.test.ts
 * 文件职责：全面验证 SenseVoice Small 直接 ONNX 运行时、协议与缓存路由、词级时间戳和语言回退逻辑。
 * 主要内容：使用紧凑合成 ONNX metadata_props protobuf 测试解析与异常分支，校验 80 维 Kaldi Fbank/LFR-6/CMVN 数值特征、CTC 去重与 60 ms 词级时间戳、张量与会话释放，以及 `video.ts`/`normalizeVideoAndMedia.ts`/`transcription.ts`/`modelFiles.ts`/`sharedModelDirectory.ts`/`modelCache.ts`/`workerProtocol.ts`/`karaokeLogic.ts`/`cueTimeline.ts` 对 `sensevoice-small` 与可选 `words` 的兼容性。
 * 模块边界：不加载真实 228 MiB 模型权重、不访问网络；`onnxruntime-web` 与缓存均通过 mock / 依赖注入隔离。
 */
import {afterEach, describe, expect, it, vi} from 'vitest';
import {parseVideoBackgroundResponse, isVideoTranscriptionResult} from '@/src/core/messaging/video';
import {Config} from '@/src/core/config/model/configClass';
import {normalizeVideoAndMediaConfig} from '@/src/core/config/model/normalizeVideoAndMedia';
import {
  SENSEVOICE_SUPPORTED_LANGUAGES,
  getVideoLocalTranscriptionDownloadBytes,
  getVideoLocalTranscriptionInferenceTimeoutMs,
  getVideoLocalTranscriptionModelId,
  getVideoLocalTranscriptionRequestTimeoutMs,
  getVideoLocalTranscriptionWorkerTimeoutMs,
  isSenseVoiceSupportedLanguage,
  normalizeVideoLocalTranscriptionModel,
  normalizeVideoLocalTranscriptionModels,
} from '@/src/features/video-subtitle/transcription';
import {
  VIDEO_AI_SENSEVOICE_MODEL_FILES,
  VIDEO_AI_SENSEVOICE_MODEL_REVISION,
  getVideoAiModelFileSets,
} from '@/src/features/video-subtitle/modelFiles';
import {
  createSharedVideoAiModelCache,
  readSharedVideoAiModels,
  sharedModelFileUrl,
} from '@/src/features/video-subtitle/sharedModelDirectory';
import {
  cacheVideoAiModelFiles,
  getVideoAiModelFileUrl,
  readCachedVideoAiModelState,
} from '@/src/features/video-subtitle/offscreen/modelCache';
import {parseVideoWorkerRequest} from '@/src/features/video-subtitle/workerProtocol';
import {locateVideoKaraokeWordPosition} from '@/src/features/video-subtitle/content/karaokeLogic';
import {
  mergeVideoAiSubtitleCues,
  normalizeVideoAiSubtitleTimeline,
} from '@/src/features/video-subtitle/content/video-ai/cueTimeline';
import {sharedDirectoryFixture} from './helpers/sharedVideoModelDirectory';

const ortMocks = vi.hoisted(() => ({
  wasm: {} as Record<string, unknown>,
  create: vi.fn(),
  tensors: [] as Array<{type: string; data: Float32Array | Int32Array; dims: readonly number[]; dispose: ReturnType<typeof vi.fn>}>,
}));

vi.mock('onnxruntime-web', () => ({
  env: {wasm: ortMocks.wasm},
  InferenceSession: {create: ortMocks.create},
  Tensor: class FakeTensor {
    readonly type: string;
    readonly data: Float32Array | Int32Array;
    readonly dims: readonly number[];
    readonly dispose = vi.fn();
    constructor(type: string, data: Float32Array | Int32Array, dims: readonly number[]) {
      this.type = type;
      this.data = data;
      this.dims = dims;
      ortMocks.tensors.push(this);
    }
  },
}));

import {
  SENSEVOICE_MODEL_ID,
  SENSEVOICE_MODEL_URL,
  SENSEVOICE_TOKENS_URL,
  appendSenseVoiceArgMaxNode,
  createSenseVoiceSession,
  decodeSenseVoiceLogits,
  decodeSenseVoiceTokenIds,
  extractSenseVoiceFeatures,
  parseSenseVoiceOnnxMetadata,
  parseSenseVoiceTokens,
  resolveSenseVoiceLanguageId,
  type SenseVoiceMetadata,
  type SenseVoiceOrtLike,
  type SenseVoiceTensorLike,
} from '@/src/features/video-subtitle/offscreen/senseVoiceRunner';

const enc = new TextEncoder();

function encodeVarint(value: number): number[] {
  const bytes: number[] = [];
  let v = value;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  bytes.push(v);
  return bytes;
}

function encodeMetadataEntry(key: string, value?: string, reverseOrder = false): number[] {
  const keyBytes = Array.from(enc.encode(key));
  const fieldKey = [0x0a, ...encodeVarint(keyBytes.length), ...keyBytes];
  const fieldVal = value === undefined
    ? []
    : (() => {
      const valBytes = Array.from(enc.encode(value));
      return [0x12, ...encodeVarint(valBytes.length), ...valBytes];
    })();
  const body = reverseOrder ? [...fieldVal, ...fieldKey] : [...fieldKey, ...fieldVal];
  return [0x72, ...encodeVarint(body.length), ...body];
}

function buildSyntheticModelBytes(
  extraProps: Record<string, string | undefined> = {},
  options: {
    lfrWindowSize?: number;
    lfrWindowShift?: number;
    negMean?: number[];
    invStd?: number[];
    prefixPaddingBytes?: number;
    includeNoise?: boolean;
    reverseEntryOrder?: boolean;
    omitNegMean?: boolean;
    omitInvStd?: boolean;
  } = {},
): Uint8Array {
  const m = options.lfrWindowSize ?? 7;
  const dim = m * 80;
  const negMean = options.negMean ?? Array.from({length: dim}, (_, i) => (i % 5) * -0.1);
  const invStd = options.invStd ?? Array.from({length: dim}, () => 1.0);
  const bytes: number[] = [];
  if (options.prefixPaddingBytes) {
    for (let i = 0; i < options.prefixPaddingBytes; i += 1) bytes.push(0xaa);
  }
  if (options.includeNoise) {
    // 模拟权重中的伪 0x72 字节：空长度、越界长度、非法字段 tag、非法 UTF-8、缺少 key。
    bytes.push(
      0x72, 0x00,
      0x72, 0xff, 0xff, 0xff, 0xff, 0x7f,
      0x72, 0x02, 0x1a, 0x00,
      0x72, 0x03, 0x0a, 0x01, 0xff,
      0x72, 0x02, 0x12, 0x00,
      0x72, 0x02, 0x0a, 0x05,
      0x72, 0x06, 0x0a, 0x01, 0x61, 0x12, 0x05, 0x62,
      0x72, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01,
    );
  }
  const entries: Array<[string, string | undefined]> = [
    ['lfr_window_size', String(m)],
    ['lfr_window_shift', String(options.lfrWindowShift ?? 6)],
    ...(options.omitNegMean ? [] : [['neg_mean', negMean.join(',')] as [string, string]]),
    ...(options.omitInvStd ? [] : [['inv_stddev', invStd.join(',')] as [string, string]]),
    ...Object.entries(extraProps),
  ];
  for (const [k, v] of entries) {
    bytes.push(...encodeMetadataEntry(k, v, options.reverseEntryOrder));
  }
  return Uint8Array.from(bytes);
}

function buildLogits(rows: number[][], vocabSize: number): Float32Array {
  const data = new Float32Array(rows.length * vocabSize);
  rows.forEach((row, t) => {
    for (let v = 0; v < vocabSize; v += 1) {
      data[t * vocabSize + v] = row[v] ?? -10;
    }
  });
  return data;
}

function oneHot(id: number, vocabSize: number): number[] {
  const row = Array<number>(vocabSize).fill(-10);
  row[id] = 10;
  return row;
}

function createFakeMetadata(overrides: Partial<SenseVoiceMetadata> = {}): SenseVoiceMetadata {
  const dim = (overrides.lfrWindowSize ?? 7) * 80;
  return {
    negMean: new Float32Array(dim),
    invStd: new Float32Array(dim).fill(1),
    lfrWindowSize: 7,
    lfrWindowShift: 6,
    langIds: {auto: 0, zh: 3, en: 4, yue: 7, ja: 11, ko: 12},
    withItn: 14,
    ...overrides,
  };
}

afterEach(() => {
  ortMocks.create.mockReset();
  ortMocks.tensors.length = 0;
  for (const key of Object.keys(ortMocks.wasm)) delete ortMocks.wasm[key];
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('SenseVoice ONNX metadata parser', () => {
  it('parses metadata_props from the trailing 64 KB while skipping stray 0x72 bytes', () => {
    const bytes = buildSyntheticModelBytes(
      {
        lang_auto: '1',
        lang_zh: '2',
        lang_en: '5',
        lang_yue: '8',
        lang_ja: '10',
        lang_ko: '13',
        with_itn: '15',
        empty_val: undefined,
      },
      {
        prefixPaddingBytes: 70_000,
        includeNoise: true,
        reverseEntryOrder: true,
      },
    );
    const meta = parseSenseVoiceOnnxMetadata(bytes);
    expect(meta.lfrWindowSize).toBe(7);
    expect(meta.lfrWindowShift).toBe(6);
    expect(meta.negMean).toHaveLength(560);
    expect(meta.invStd).toHaveLength(560);
    expect(meta.negMean[1]).toBeCloseTo(-0.1, 6);
    expect(meta.langIds).toEqual({auto: 1, zh: 2, en: 5, yue: 8, ja: 10, ko: 13});
    expect(meta.withItn).toBe(15);
  });

  it('uses documented defaults when optional LFR/language/ITN props are omitted and rejects truncated/corrupt props', () => {
    const minimal = Uint8Array.from([
      ...encodeMetadataEntry('neg_mean', Array<string>(560).fill('0').join(',')),
      ...encodeMetadataEntry('inv_stddev', Array<string>(560).fill('1').join(',')),
      0x72, // trailing truncated varint
    ]);
    const meta = parseSenseVoiceOnnxMetadata(minimal);
    expect(meta.lfrWindowSize).toBe(7);
    expect(meta.lfrWindowShift).toBe(6);
    expect(meta.langIds).toEqual({auto: 0, zh: 3, en: 4, yue: 7, ja: 11, ko: 12});
    expect(meta.withItn).toBe(14);

    expect(() => parseSenseVoiceOnnxMetadata(buildSyntheticModelBytes({}, {omitNegMean: true}))).toThrow('neg_mean');
    expect(() => parseSenseVoiceOnnxMetadata(buildSyntheticModelBytes({}, {omitInvStd: true}))).toThrow('inv_stddev');
    expect(() => parseSenseVoiceOnnxMetadata(buildSyntheticModelBytes({}, {negMean: [0, 1]}))).toThrow('长度无效');
    expect(() => parseSenseVoiceOnnxMetadata(buildSyntheticModelBytes({neg_mean: ['0', '', ...Array<string>(558).fill('0')].join(',')}))).toThrow('为空');
    expect(() => parseSenseVoiceOnnxMetadata(buildSyntheticModelBytes({neg_mean: ['NaN', ...Array<string>(559).fill('0')].join(',')}))).toThrow('非有限值');
    expect(() => parseSenseVoiceOnnxMetadata(buildSyntheticModelBytes({lfr_window_size: 'abc'}))).toThrow('无效');
    expect(() => parseSenseVoiceOnnxMetadata(buildSyntheticModelBytes({lfr_window_size: '0'}))).toThrow('超出范围');
  });
});

describe('SenseVoice tokens & language ID mapping', () => {
  it('parses token/id lines using lastIndexOf space and skips malformed rows', () => {
    const tokens = parseSenseVoiceTokens('<blank> 0\r\n▁foo bar 1\nno-space\n 2\nbad alpha\nhuge 99999999999999999999\n<|zh|> 3\n');
    expect(tokens[0]).toBe('<blank>');
    expect(tokens[1]).toBe('▁foo bar');
    expect(tokens[2]).toBeUndefined();
    expect(tokens[3]).toBe('<|zh|>');
  });

  it('maps supported language tags and falls back to auto', () => {
    const meta = createFakeMetadata();
    expect(resolveSenseVoiceLanguageId(undefined, meta)).toBe(0);
    expect(resolveSenseVoiceLanguageId('auto', meta)).toBe(0);
    expect(resolveSenseVoiceLanguageId('zh-Hans', meta)).toBe(3);
    expect(resolveSenseVoiceLanguageId('en-US', meta)).toBe(4);
    expect(resolveSenseVoiceLanguageId('yue-Hant', meta)).toBe(7);
    expect(resolveSenseVoiceLanguageId('zh-yue', meta)).toBe(7);
    expect(resolveSenseVoiceLanguageId('ja-JP', meta)).toBe(11);
    expect(resolveSenseVoiceLanguageId('ko-KR', meta)).toBe(12);
    expect(resolveSenseVoiceLanguageId('fr-FR', meta)).toBe(0);
  });
});

describe('SenseVoice pure JS Kaldi Fbank + LFR-6 + CMVN', () => {
  it('returns empty features when audio is shorter than one 400-sample frame', () => {
    const meta = createFakeMetadata();
    expect(extractSenseVoiceFeatures(new Float32Array(0), meta)).toEqual({
      features: new Float32Array(0),
      frames: 0,
      featureDim: 560,
    });
    expect(extractSenseVoiceFeatures(new Float32Array(399), meta).frames).toBe(0);
  });

  it('extracts deterministic LFR-6 CMVN features from 400-sample and multi-frame PCM16k audio', () => {
    const meta = createFakeMetadata({
      negMean: new Float32Array(560).fill(-1),
      invStd: new Float32Array(560).fill(2),
    });
    // 单帧静音（含直流偏置）：DC 去均值后所有频点为 0，log(1e-10) ≈ -23.02585，CMVN -> (-23.02585 - 1) * 2
    const dc = new Float32Array(400).fill(0.25);
    const single = extractSenseVoiceFeatures(dc, meta);
    expect(single.frames).toBe(1);
    expect(single.features).toHaveLength(560);
    expect(single.features[0]).toBeCloseTo((Math.log(1e-10) - 1) * 2, 4);

    // 1 秒 1 kHz 正弦波 -> 98 fbank 帧 -> ceil(98 / 6) = 17 LFR 帧
    const pcm = new Float32Array(16_000);
    for (let i = 0; i < pcm.length; i += 1) {
      pcm[i] = 0.5 * Math.sin((2 * Math.PI * 1000 * i) / 16_000);
    }
    const result = extractSenseVoiceFeatures(pcm, meta);
    expect(result.frames).toBe(17);
    expect(result.features).toHaveLength(17 * 560);
    for (let i = 0; i < result.features.length; i += 1) {
      expect(Number.isFinite(result.features[i]!)).toBe(true);
    }
    // 1 kHz 对应的中低频 Mel bin 能量应显著高于直流静音基线。
    const floorNorm = (Math.log(1e-10) - 1) * 2;
    let maxVal = -Infinity;
    for (let d = 0; d < 80; d += 1) maxVal = Math.max(maxVal, result.features[3 * 80 + d]!);
    expect(maxVal).toBeGreaterThan(floorNorm + 20);
  });
});

describe('SenseVoice CTC decoder & 60 ms word timestamps', () => {
  it('handles empty/control-only logits, collapses repeats, strips tags, and aligns timestamps', () => {
    const tokens = [
      '<blank>', '<|en|>', '<|Speech|>', '<|EMO_UNKNOWN|>', '<|withitn|>',
      '▁Hello', '▁wor', 'ld', ',', '▁you', '!', '▁', '▁Next', '.',
    ];
    const V = tokens.length;
    expect(decodeSenseVoiceLogits([], 0, V, tokens, {audioDurationMs: 1000})).toEqual({text: '', words: [], segments: []});
    expect(decodeSenseVoiceLogits([], 4, 0, tokens, {audioDurationMs: 1000})).toEqual({text: '', words: [], segments: []});

    // 仅含控制标签 + 词表空洞 ID
    const sparseTokens = [...tokens];
    sparseTokens[2] = '';
    const onlyTags = buildLogits([oneHot(1, V), oneHot(2, V), oneHot(0, V)], V);
    expect(decodeSenseVoiceLogits(onlyTags, 3, V, sparseTokens, {audioDurationMs: 1000})).toEqual({
      text: '',
      detectedLanguage: 'en',
      words: [],
      segments: [],
    });
    const noLangTag = buildLogits([oneHot(2, V)], V);
    expect(decodeSenseVoiceLogits(noLangTag, 1, V, tokens, {audioDurationMs: 1000})).toEqual({
      text: '',
      words: [],
      segments: [],
    });

    const rows = [
      oneHot(1, V), // frame 0 <|en|>
      oneHot(2, V), // frame 1 <|Speech|>
      oneHot(3, V), // frame 2 <|EMO_UNKNOWN|>
      oneHot(4, V), // frame 3 <|withitn|>
      oneHot(5, V), // frame 4 ▁Hello -> 0 ms
      oneHot(5, V), // frame 5 ▁Hello (collapse -> endFrame 6 -> 120 ms)
      oneHot(0, V), // frame 6 blank
      oneHot(6, V), // frame 7 ▁wor -> 180 ms
      oneHot(7, V), // frame 8 ld -> extends word to 300 ms
      oneHot(8, V), // frame 9 , -> attached to world, endFrame 10 -> 360 ms
      oneHot(11, V), // frame 10 standalone ▁
      oneHot(9, V), // frame 11 ▁you -> 420 ms
      oneHot(10, V), // frame 12 ! -> ends segment 1, endFrame 13 -> 540 ms
      oneHot(12, V), // frame 13 ▁Next -> 540 ms
      oneHot(13, V), // frame 14 . -> clamped to 620 ms
    ];
    const decoded = decodeSenseVoiceLogits(buildLogits(rows, V), rows.length, V, tokens, {audioDurationMs: 620});
    expect(decoded.detectedLanguage).toBe('en');
    expect(decoded.text).toBe('Hello world, you! Next.');
    expect(decoded.words).toEqual([
      {text: 'Hello', startMs: 0, endMs: 120},
      {text: 'world,', startMs: 180, endMs: 360},
      {text: 'you!', startMs: 420, endMs: 540},
      {text: 'Next.', startMs: 540, endMs: 620},
    ]);
    expect(decoded.segments).toHaveLength(2);
    expect(decoded.segments[0]).toEqual({
      startMs: 0,
      endMs: 540,
      text: 'Hello world, you!',
      words: decoded.words.slice(0, 3),
    });
    expect(decoded.segments[1]).toEqual({
      startMs: 540,
      endMs: 620,
      text: 'Next.',
      words: decoded.words.slice(3),
    });
  });

  it('emits per-character CJK words, attaches trailing punctuation, interpolates multi-char tokens, and handles leading/only punctuation', () => {
    const tokens = ['<blank>', '<|zh|>', '你好', '，', 'a你', '！', '▁API', '。'];
    const V = tokens.length;
    const rows = [
      oneHot(1, V), oneHot(0, V), oneHot(0, V), oneHot(0, V),
      oneHot(2, V), oneHot(3, V), oneHot(4, V), oneHot(5, V), oneHot(6, V), oneHot(7, V),
    ];
    const decoded = decodeSenseVoiceLogits(buildLogits(rows, V), rows.length, V, tokens, {audioDurationMs: 1000});
    expect(decoded.detectedLanguage).toBe('zh');
    expect(decoded.text).toBe('你好，a你！ API。');
    expect(decoded.words.map(w => w.text)).toEqual(['你', '好，', 'a', '你！', 'API。']);

    const punctOnlyTokens = ['<blank>', '！'];
    const punctOnly = decodeSenseVoiceLogits(buildLogits([oneHot(1, 2)], 2), 1, 2, punctOnlyTokens, {audioDurationMs: 200});
    expect(punctOnly).toEqual({
      text: '！',
      words: [{text: '！', startMs: 0, endMs: 0}],
      segments: [{startMs: 0, endMs: 0, text: '！', words: [{text: '！', startMs: 0, endMs: 0}]}],
    });

    const leadPunctTokens = ['<blank>', '「', '好'];
    const leadPunct = decodeSenseVoiceLogits(buildLogits([oneHot(1, 3), oneHot(2, 3)], 3), 2, 3, leadPunctTokens, {audioDurationMs: 200});
    expect(leadPunct.text).toBe('「好');

    // Opening punctuation attaches to the following CJK/Latin unit (matching karaokeLogic),
    // consecutive/mixed closing+opening tokens stay monotonic, and trailing opening punct keeps its frame time.
    const openingTokens = ['<blank>', '<|zh|>', '他', '说', '「', '你', '好', '」', 'hi', '▁「', 'you', '▁a', '）「', 'b', '走', '吧', '（', '！', '。'];
    const OV = openingTokens.length;
    const openingRows = [
      oneHot(1, OV), oneHot(0, OV), oneHot(0, OV), oneHot(0, OV),
      oneHot(2, OV), oneHot(3, OV), oneHot(4, OV), oneHot(5, OV), oneHot(6, OV), oneHot(7, OV),
      oneHot(8, OV), oneHot(9, OV), oneHot(10, OV),
      oneHot(11, OV), oneHot(12, OV), oneHot(13, OV),
      oneHot(14, OV), oneHot(15, OV), oneHot(16, OV),
    ];
    const openingDecoded = decodeSenseVoiceLogits(buildLogits(openingRows, OV), openingRows.length, OV, openingTokens, {audioDurationMs: 2000});
    expect(openingDecoded.words.map(w => w.text)).toEqual([
      '他', '说', '「你', '好」', 'hi', '「you', 'a）', '「b', '走', '吧', '（',
    ]);
    for (let i = 1; i < openingDecoded.words.length; i += 1) {
      expect(openingDecoded.words[i]!.startMs).toBeGreaterThanOrEqual(openingDecoded.words[i - 1]!.endMs);
      expect(openingDecoded.words[i]!.endMs).toBeGreaterThanOrEqual(openingDecoded.words[i]!.startMs);
    }
    expect(openingDecoded.words[5]).toMatchObject({text: '「you'});
    expect(openingDecoded.text).toContain('hi 「you a）');
    expect(openingDecoded.words.at(-1)).toEqual({text: '（', startMs: 840, endMs: 900});

    // Double leading closing punct, double opening punct, and non-finite audioDurationMs clamp safely.
    const dblTokens = ['<blank>', '！', '。', '「', '「', '好'];
    const DV = dblTokens.length;
    const dblRows = [oneHot(1, DV), oneHot(2, DV), oneHot(3, DV), oneHot(4, DV), oneHot(5, DV)];
    const dblDecoded = decodeSenseVoiceLogits(buildLogits(dblRows, DV), dblRows.length, DV, dblTokens, {audioDurationMs: 500});
    expect(dblDecoded.words.map(w => w.text)).toEqual(['！。「「好']);
    const nanDuration = decodeSenseVoiceLogits(buildLogits(dblRows, DV), dblRows.length, DV, dblTokens, {audioDurationMs: Number.NaN});
    expect(nanDuration.words[0]).toEqual({text: '！。「「好', startMs: 0, endMs: 0});
  });
});

describe('createSenseVoiceSession lifecycle & tensor disposal', () => {
  it('loads from injected cache, validates assets, runs ORT inference, handles 2D/3D logits, and strictly disposes all tensors', async () => {
    const modelBytes = buildSyntheticModelBytes();
    const tokensText = '<blank> 0\n<|en|> 1\n<|Speech|> 2\n<|EMO|> 3\n<|withitn|> 4\n▁Hi 5\n';
    const inputTensors: Array<{dispose: ReturnType<typeof vi.fn>}> = [];
    const outputDispose = vi.fn();
    const release = vi.fn(async () => undefined);
    const run = vi.fn(async (feeds: Record<string, SenseVoiceTensorLike>): Promise<Record<string, SenseVoiceTensorLike>> => {
      expect(Object.keys(feeds).sort()).toEqual(['language', 'text_norm', 'x', 'x_length']);
      expect(feeds.x!.dims).toEqual([1, 1, 560]);
      expect(feeds.x_length!.data[0]).toBe(1);
      expect(feeds.language!.data[0]).toBe(4);
      expect(feeds.text_norm!.data[0]).toBe(14);
      return {
        logits: {
          data: buildLogits([oneHot(1, 6), oneHot(2, 6), oneHot(3, 6), oneHot(4, 6), oneHot(5, 6)], 6),
          dims: [1, 5, 6],
          dispose: outputDispose,
        },
      };
    });
    const fakeOrt: SenseVoiceOrtLike = {
      env: {wasm: {}},
      Tensor: class {
        readonly data: Float32Array | Int32Array;
        readonly dims: readonly number[];
        readonly dispose = vi.fn();
        constructor(_t: 'float32' | 'int32', data: Float32Array | Int32Array, dims: readonly number[]) {
          this.data = data;
          this.dims = dims;
          inputTensors.push(this);
        }
      },
      InferenceSession: {create: vi.fn(async () => ({run, release}))},
    };
    const cache = {
      match: async (url: string) => url === SENSEVOICE_MODEL_URL
        ? new Response(modelBytes.slice())
        : url === SENSEVOICE_TOKENS_URL
          ? new Response(tokensText)
          : undefined,
    };

    const session = await createSenseVoiceSession({
      ort: fakeOrt,
      cache,
      numThreads: 2,
      resolveWasmPaths: () => ({mjs: '/a.mjs', wasm: '/a.wasm'}),
    });
    expect(session.threads).toBe(2);
    expect(session.vocabSize).toBe(6);

    // 空音频不调用 session.run
    const empty = await session.transcribe(new Float32Array(0));
    expect(empty.text).toBe('');
    expect(run).not.toHaveBeenCalled();

    const res = await session.transcribe(new Float32Array(400), 'en-US');
    expect(res.text).toBe('Hi');
    expect(res.detectedLanguage).toBe('en');
    expect(outputDispose).toHaveBeenCalledOnce();
    expect(inputTensors).toHaveLength(4);
    for (const t of inputTensors) expect(t.dispose).toHaveBeenCalledOnce();

    // 2D logits + 无具名 logits 属性时回退首输出
    run.mockResolvedValueOnce({
      out: {
        data: buildLogits([oneHot(1, 6), oneHot(2, 6), oneHot(3, 6), oneHot(4, 6), oneHot(5, 6)], 6),
        dims: [5, 6],
        dispose: outputDispose,
      },
    });
    expect((await session.transcribe(new Float32Array(400))).text).toBe('Hi');

    // 缺少输出张量 & 非法维度 -> 仍严格释放输入张量
    run.mockResolvedValueOnce({});
    await expect(session.transcribe(new Float32Array(400))).rejects.toThrow('未返回 logits');
    run.mockResolvedValueOnce({logits: {data: new Float32Array(1), dims: [1], dispose: outputDispose}});
    await expect(session.transcribe(new Float32Array(400))).rejects.toThrow('维度无效');
    expect(inputTensors).toHaveLength(16);
    for (const t of inputTensors) expect(t.dispose).toHaveBeenCalledOnce();

    // 推理抛错仍释放输入张量
    run.mockRejectedValueOnce(new Error('ort boom'));
    await expect(session.transcribe(new Float32Array(400))).rejects.toThrow('ort boom');
    expect(inputTensors).toHaveLength(20);
    for (const t of inputTensors) expect(t.dispose).toHaveBeenCalledOnce();

    // 幂等释放及释放后调用报错
    await session.dispose();
    await session.dispose();
    expect(release).toHaveBeenCalledOnce();
    await expect(session.transcribe(new Float32Array(400))).rejects.toThrow('SenseVoice 会话已释放');

    // 后续 Tensor 构造抛错时，已分配的前置输入张量仍被释放
    const partialTensors: Array<{dispose: ReturnType<typeof vi.fn>}> = [];
    let tensorCount = 0;
    const partialOrt: SenseVoiceOrtLike = {
      Tensor: class {
        readonly data: ArrayLike<number> = [];
        dispose = vi.fn();
        constructor() {
          tensorCount += 1;
          if (tensorCount === 3) throw new Error('tensor alloc boom');
          partialTensors.push(this);
        }
      },
      env: {wasm: {numThreads: 1}},
      InferenceSession: {create: vi.fn()},
    };
    const partialSession = await createSenseVoiceSession({
      modelBytes,
      tokensText,
      ort: partialOrt,
      createSession: async () => ({run: vi.fn(), release: vi.fn()}),
    });
    await expect(partialSession.transcribe(new Float32Array(400))).rejects.toThrow('tensor alloc boom');
    expect(partialTensors).toHaveLength(2);
    for (const t of partialTensors) expect(t.dispose).toHaveBeenCalledOnce();
    await partialSession.dispose();
  });

  it('uses dynamic onnxruntime-web import, default cache/WASM resolution, custom createSession, and rejects incomplete cache or empty tokens', async () => {
    const modelBytes = buildSyntheticModelBytes();
    const tokensText = '<blank> 0\nhi 1\n';
    const release = vi.fn();
    ortMocks.create.mockResolvedValue({run: vi.fn(), release});
    vi.stubGlobal('location', {href: 'chrome-extension://test/offscreen.html'});
    const cacheMap = new Map<string, Response>([
      [SENSEVOICE_MODEL_URL, new Response(modelBytes.slice())],
      [SENSEVOICE_TOKENS_URL, new Response(tokensText)],
    ]);
    vi.stubGlobal('caches', {
      open: async () => ({match: async (url: string) => cacheMap.get(url)?.clone()}),
    });

    const dynamicSession = await createSenseVoiceSession();
    expect(ortMocks.create).toHaveBeenCalledOnce();
    expect(ortMocks.wasm.proxy).toBe(false);
    await dynamicSession.dispose();

    const customCreate = vi.fn(async () => ({run: vi.fn()}));
    await createSenseVoiceSession({modelBytes, tokensText, createSession: customCreate});
    expect(customCreate).toHaveBeenCalledWith(modelBytes, {
      executionProviders: ['wasm'],
      enableCpuMemArena: true,
      enableMemPattern: true,
      executionMode: 'sequential',
    });

    await expect(createSenseVoiceSession({modelBytes, tokensText: 'invalid'})).rejects.toThrow('tokens.txt 词表为空');
    const cancelModel = vi.fn(async () => {throw new Error('close model failed');});
    await expect(createSenseVoiceSession({
      cache: {match: async (url: string) => url === SENSEVOICE_MODEL_URL ? {body: {cancel: cancelModel}} as unknown as Response : undefined},
    })).rejects.toThrow('缓存不完整');
    expect(cancelModel).toHaveBeenCalledOnce();
    const cancelTokens = vi.fn(async () => {throw new Error('close tokens failed');});
    await expect(createSenseVoiceSession({
      cache: {match: async (url: string) => url === SENSEVOICE_TOKENS_URL ? {body: {cancel: cancelTokens}} as unknown as Response : undefined},
    })).rejects.toThrow('缓存不完整');
    expect(cancelTokens).toHaveBeenCalledOnce();
  });
});

describe('SenseVoice core contracts, cache routing, karaoke & cueTimeline', () => {
  it('supports sensevoice-small across config, messaging, model metadata, timeouts, modelFiles, and workerProtocol', () => {
    const cfg = new Config();
    cfg.videoLocalModel = 'sensevoice-small';
    normalizeVideoAndMediaConfig(cfg, {videoLocalModel: 'sensevoice-small'});
    expect(cfg.videoLocalModel).toBe('sensevoice-small');

    expect(SENSEVOICE_SUPPORTED_LANGUAGES).toEqual(['zh', 'en', 'ja', 'ko', 'yue']);
    expect(isSenseVoiceSupportedLanguage()).toBe(true);
    expect(isSenseVoiceSupportedLanguage('auto')).toBe(true);
    expect(isSenseVoiceSupportedLanguage('zh-CN')).toBe(true);
    expect(isSenseVoiceSupportedLanguage('zh-yue')).toBe(true);
    expect(isSenseVoiceSupportedLanguage('en-US')).toBe(true);
    expect(isSenseVoiceSupportedLanguage('ja')).toBe(true);
    expect(isSenseVoiceSupportedLanguage('ko-KR')).toBe(true);
    expect(isSenseVoiceSupportedLanguage('yue')).toBe(true);
    expect(isSenseVoiceSupportedLanguage('fr')).toBe(false);
    expect(isSenseVoiceSupportedLanguage('de-DE')).toBe(false);

    expect(normalizeVideoLocalTranscriptionModel('sensevoice-small')).toBe('sensevoice-small');
    expect(normalizeVideoLocalTranscriptionModels(['sensevoice-small', 'tiny', 'bad'])).toEqual(['sensevoice-small', 'tiny']);
    expect(getVideoLocalTranscriptionModelId('sensevoice-small')).toBe(SENSEVOICE_MODEL_ID);
    expect(getVideoLocalTranscriptionDownloadBytes('sensevoice-small')).toBe(230_000_000);
    expect(getVideoLocalTranscriptionInferenceTimeoutMs('sensevoice-small')).toBe(30_000);
    expect(getVideoLocalTranscriptionWorkerTimeoutMs('sensevoice-small')).toBe(60_000);
    expect(getVideoLocalTranscriptionRequestTimeoutMs('sensevoice-small')).toBe(75_000);

    expect(VIDEO_AI_SENSEVOICE_MODEL_REVISION).toBe('main');
    expect(VIDEO_AI_SENSEVOICE_MODEL_FILES).toEqual(['model.int8.onnx', 'tokens.txt']);
    expect(getVideoAiModelFileSets('sensevoice-small')).toEqual([VIDEO_AI_SENSEVOICE_MODEL_FILES]);
    expect(parseVideoWorkerRequest({requestId: 1, type: 'transcribe', model: 'sensevoice-small'}).model).toBe('sensevoice-small');

    expect(isVideoTranscriptionResult({
      text: 'Hi',
      model: 'sensevoice-small',
      segments: [{startMs: 0, endMs: 120, text: 'Hi', words: [{text: 'Hi', startMs: 0, endMs: 120}]}],
    })).toBe(true);
    expect(parseVideoBackgroundResponse('fluentReadGetLocalVideoModelState', {
      success: true,
      models: ['sensevoice-small'],
      available: {tiny: false, base: false, small: false, 'sensevoice-small': true},
    })).toMatchObject({models: ['sensevoice-small'], available: {'sensevoice-small': true}});
    expect(parseVideoBackgroundResponse('fluentReadGetLocalVideoModelState', {
      success: true,
      models: ['tiny'],
      available: {tiny: true, base: false, small: false},
    })).toMatchObject({models: ['tiny']});
  });

  it('routes SenseVoice downloads and shared directory allowlist strictly to Hugging Face', async () => {
    expect(getVideoAiModelFileUrl('sensevoice-small', 'model.int8.onnx')).toBe(SENSEVOICE_MODEL_URL);
    expect(getVideoAiModelFileUrl('sensevoice-small', 'tokens.txt')).toBe(SENSEVOICE_TOKENS_URL);
    expect(sharedModelFileUrl('sensevoice-small', 'model.int8.onnx')).toBe(SENSEVOICE_MODEL_URL);
    expect(getVideoAiModelFileUrl('tiny', 'config.json')).toContain('https://modelscope.cn/models/');

    const f = sharedDirectoryFixture();
    f.setStored(f.handle);
    const shared = (await createSharedVideoAiModelCache())!;
    await expect(shared.match('https://huggingface.co/untrusted/repo/resolve/main/model.int8.onnx')).resolves.toBeUndefined();
    await expect(shared.match(SENSEVOICE_MODEL_URL.replace('/main/', '/%XX/'))).resolves.toBeUndefined();
    await expect(shared.match(SENSEVOICE_MODEL_URL.replace('/main/', '/old/'))).resolves.toBeUndefined();
    await expect(shared.match(SENSEVOICE_MODEL_URL.replace('model.int8.onnx', 'other.bin'))).resolves.toBeUndefined();
    await shared.put(SENSEVOICE_MODEL_URL, new Response('onnx', {headers: {'Content-Length': '4'}}));
    await shared.put(SENSEVOICE_TOKENS_URL, new Response('tok', {headers: {'Content-Length': '3'}}));
    await expect(readSharedVideoAiModels(shared)).resolves.toEqual(['sensevoice-small']);

    vi.stubGlobal('indexedDB', undefined);
    const entries = new Map<string, string>();
    vi.stubGlobal('caches', {
      has: async () => true,
      open: async () => ({
        match: async (url: string) => entries.has(url) ? new Response(entries.get(url)) : undefined,
        put: async (url: string, resp: Response) => {entries.set(url, await resp.text());},
      }),
    });
    const fetcher = vi.fn(async (_url: string) => new Response('downloaded'));
    vi.stubGlobal('fetch', fetcher);
    await cacheVideoAiModelFiles('sensevoice-small', 'fp16', undefined, {preference: 'official'});
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(new Set(fetcher.mock.calls.map(([url]) => url))).toEqual(new Set([SENSEVOICE_MODEL_URL, SENSEVOICE_TOKENS_URL]));
    await expect(readCachedVideoAiModelState(['sensevoice-small'])).resolves.toMatchObject({
      localModels: ['sensevoice-small'],
    });
  });

  it('locates exact word timestamps in karaokeLogic and clips/merges optional words in cueTimeline', () => {
    const words = [
      {text: 'Hello', startMs: 100, endMs: 300},
      {text: 'zero', startMs: 400, endMs: 400},
      {text: 'world', startMs: 500, endMs: 900},
    ];
    expect(locateVideoKaraokeWordPosition([], 200)).toEqual({index: 0, fraction: 0});
    expect(locateVideoKaraokeWordPosition(undefined, 200)).toEqual({index: 0, fraction: 0});
    expect(locateVideoKaraokeWordPosition(null, 200)).toEqual({index: 0, fraction: 0});
    expect(locateVideoKaraokeWordPosition(words, Number.NaN)).toEqual({index: 0, fraction: 0});
    expect(locateVideoKaraokeWordPosition(words, 50)).toEqual({index: 0, fraction: 0});
    expect(locateVideoKaraokeWordPosition(words, 200)).toEqual({index: 0, fraction: 0.5});
    expect(locateVideoKaraokeWordPosition(words, 350)).toEqual({index: 1, fraction: 0});
    expect(locateVideoKaraokeWordPosition(words, 400)).toEqual({index: 2, fraction: 0});
    expect(locateVideoKaraokeWordPosition(words, 700)).toEqual({index: 2, fraction: 0.5});
    expect(locateVideoKaraokeWordPosition(words, 900)).toEqual({index: 3, fraction: 0});

    // Non-monotonic, overlapping, inverted, and non-finite timings are normalized deterministically.
    const messyWords = [
      {text: '你', startMs: Number.NaN, endMs: 120},
      {text: '好', startMs: 60, endMs: 240}, // overlaps previous word -> clamped to 120..240
      {text: 'API', startMs: 300, endMs: Number.NaN}, // non-finite end -> 300..300
      {text: 'test', startMs: 420, endMs: 300}, // inverted -> 420..420
      {text: '!', startMs: 420, endMs: 540},
    ];
    expect(locateVideoKaraokeWordPosition(messyWords, 60)).toEqual({index: 0, fraction: 0.5});
    expect(locateVideoKaraokeWordPosition(messyWords, 180)).toEqual({index: 1, fraction: 0.5});
    expect(locateVideoKaraokeWordPosition(messyWords, 300)).toEqual({index: 3, fraction: 0});
    expect(locateVideoKaraokeWordPosition(messyWords, 480)).toEqual({index: 4, fraction: 0.5});
    expect(locateVideoKaraokeWordPosition(messyWords, 600)).toEqual({index: 5, fraction: 0});

    // End-to-end SenseVoice 60 ms word timings -> locateVideoKaraokeWordPosition for CJK + Latin.
    const svTokens = ['<blank>', '<|zh|>', '你', '好', '▁API', '！'];
    const SV = svTokens.length;
    const svRows = [oneHot(1, SV), oneHot(0, SV), oneHot(0, SV), oneHot(0, SV), oneHot(2, SV), oneHot(3, SV), oneHot(4, SV), oneHot(5, SV)];
    const svDecoded = decodeSenseVoiceLogits(buildLogits(svRows, SV), svRows.length, SV, svTokens, {audioDurationMs: 500});
    expect(svDecoded.words).toEqual([
      {text: '你', startMs: 0, endMs: 60},
      {text: '好', startMs: 60, endMs: 120},
      {text: 'API！', startMs: 120, endMs: 240},
    ]);
    expect(locateVideoKaraokeWordPosition(svDecoded.words, 30)).toEqual({index: 0, fraction: 0.5});
    expect(locateVideoKaraokeWordPosition(svDecoded.words, 90)).toEqual({index: 1, fraction: 0.5});
    expect(locateVideoKaraokeWordPosition(svDecoded.words, 180)).toEqual({index: 2, fraction: 0.5});
    expect(locateVideoKaraokeWordPosition(svDecoded.words, 240)).toEqual({index: 3, fraction: 0});

    // mergeVideoAiSubtitleCues preserves, merges, and clips words safely (and omits words when absent)
    const merged = mergeVideoAiSubtitleCues([
      {startMs: 0, durationMs: 1000, text: 'hello world', words: [{text: 'hello', startMs: 0, endMs: 400}, {text: 'world', startMs: 450, endMs: 900}]} as any,
      {startMs: 400, durationMs: 1000, text: 'hello world again', words: [{text: 'hello', startMs: 400, endMs: 600}, {text: 'again', startMs: 900, endMs: 1300}]} as any,
    ]) as Array<{words?: Array<{text: string; startMs: number; endMs: number}>}>;
    expect(merged[0]!.words).toEqual([
      {text: 'hello', startMs: 0, endMs: 400},
      {text: 'hello', startMs: 400, endMs: 600},
      {text: 'again', startMs: 900, endMs: 1300},
    ]);

    // overlapping distinct cues clip previous words
    const overlapped = mergeVideoAiSubtitleCues([
      {startMs: 0, durationMs: 1000, text: 'alpha beta', words: [{text: 'alpha', startMs: 0, endMs: 400}, {text: 'beta', startMs: 600, endMs: 950}]} as any,
      {startMs: 500, durationMs: 700, text: 'completely different sentence'} as any,
    ]) as Array<{words?: Array<{text: string; startMs: number; endMs: number}>}>;
    expect(overlapped[0]!.words).toEqual([{text: 'alpha', startMs: 0, endMs: 400}]);
    expect(overlapped[1]!.words).toBeUndefined();

    const clippedToEmpty = mergeVideoAiSubtitleCues([
      {startMs: 0, durationMs: 1000, text: 'late word', words: [{text: 'late', startMs: 800, endMs: 950}]} as any,
      {startMs: 500, durationMs: 700, text: 'other distinct topic'} as any,
    ]) as Array<{words?: Array<{text: string}>}>;
    expect(clippedToEmpty[0]!.words).toBeUndefined();

    // normalizeVideoAiSubtitleTimeline clips words at next cue start
    const normalized = normalizeVideoAiSubtitleTimeline([
      {startMs: 0, durationMs: 2000, text: 'first', spokenEndMs: 2000, words: [{text: 'a', startMs: 0, endMs: 600}, {text: 'b', startMs: 1200, endMs: 1800}]} as any,
      {startMs: 500, durationMs: 1000, text: 'second', spokenEndMs: 1500} as any,
    ]) as Array<{words?: Array<{text: string; startMs: number; endMs: number}>}>;
    expect(normalized[0]!.words).toEqual([{text: 'a', startMs: 0, endMs: 500}]);
    const normalizedEmpty = normalizeVideoAiSubtitleTimeline([
      {startMs: 0, durationMs: 2000, text: 'first', spokenEndMs: 2000, words: [{text: 'late', startMs: 900, endMs: 1500}]} as any,
      {startMs: 500, durationMs: 1000, text: 'second', spokenEndMs: 1500} as any,
    ]) as Array<{words?: Array<{text: string}>}>;
    expect(normalizedEmpty[0]!.words).toBeUndefined();

    // merge when only one side has words & correctionVariant branch
    const singleSide = mergeVideoAiSubtitleCues([
      {startMs: 0, durationMs: 900, text: 'hello world'} as any,
      {startMs: 200, durationMs: 900, text: 'hello world ok', words: [{text: 'ok', startMs: 700, endMs: 1000}]} as any,
    ]) as Array<{words?: Array<{text: string}>}>;
    expect(singleSide[0]!.words?.map(w => w.text)).toEqual(['ok']);
    const prevOnly = mergeVideoAiSubtitleCues([
      {startMs: 0, durationMs: 900, text: 'hello world', words: [{text: 'hello', startMs: 0, endMs: 400}]} as any,
      {startMs: 200, durationMs: 900, text: 'hello world ok'} as any,
    ]) as Array<{words?: Array<{text: string}>}>;
    expect(prevOnly[0]!.words?.map(w => w.text)).toEqual(['hello']);
  });

  it('appends ArgMax(axis=-1) protobuf node safely and decodes compact token IDs', async () => {
    const vi32 = (value: number): Uint8Array => {
      const bytes: number[] = [];
      let v = value;
      do { const b = v % 128; v = Math.floor(v / 128); bytes.push(b + (v > 0 ? 128 : 0)); } while (v > 0);
      return Uint8Array.from(bytes);
    };
    const join = (...parts: Uint8Array[]): Uint8Array => {
      const out = new Uint8Array(parts.reduce((s, p) => s + p.byteLength, 0));
      let off = 0; for (const p of parts) { out.set(p, off); off += p.byteLength; }
      return out;
    };
    const pbB = (n: number, b: Uint8Array) => join(vi32((n << 3) | 2), vi32(b.byteLength), b);
    const pbI = (n: number, v: number) => join(vi32((n << 3) | 0), vi32(v));
    const pbS = (n: number, s: string) => pbB(n, new TextEncoder().encode(s));
    const mk = (opts: {opset?: number; domain?: string; outputs?: string[]; includeGraph?: boolean; includeMeta?: boolean; extra?: Uint8Array[]} = {}) => {
      const oi = pbB(8, join(...(opts.domain ? [pbS(1, opts.domain)] : []), pbI(2, opts.opset ?? 13)));
      const gm = [
        pbB(1, join(pbS(1, 'x'), pbS(2, 'logits'), pbS(3, 'id0'), pbS(4, 'Identity'))),
        ...(opts.outputs ?? ['logits']).map(name => pbB(12, join(pbS(1, name), pbB(2, pbB(1, pbI(1, 1)))))),
      ];
      const meta = opts.includeMeta
        ? [pbB(14, join(pbS(1, 'neg_mean'), pbS(2, Array(560).fill('0').join(',')))), pbB(14, join(pbS(1, 'inv_stddev'), pbS(2, Array(560).fill('1').join(','))))]
        : [];
      return join(pbI(1, 6), oi, ...(opts.includeGraph === false ? [] : [pbB(7, join(...gm))]), ...meta, ...(opts.extra ?? []));
    };
    const valid = mk();
    const out = appendSenseVoiceArgMaxNode(valid);
    expect(out.appended).toBe(true);
    expect(new TextDecoder('latin1').decode(out.bytes)).toContain('__fr_sv_argmax');
    expect(appendSenseVoiceArgMaxNode(mk({opset: 10})).appended).toBe(false);
    expect(appendSenseVoiceArgMaxNode(mk({domain: 'com.custom'})).appended).toBe(false);
    expect(appendSenseVoiceArgMaxNode(mk({outputs: []})).appended).toBe(false);
    expect(appendSenseVoiceArgMaxNode(mk({outputs: ['a', 'b']})).appended).toBe(false);
    expect(appendSenseVoiceArgMaxNode(mk({outputs: ['other']})).appended).toBe(false);
    expect(appendSenseVoiceArgMaxNode(mk({includeGraph: false})).appended).toBe(false);
    expect(appendSenseVoiceArgMaxNode(mk({extra: [new Uint8Array([(15 << 3) | 1, 0, 0, 0, 0, 0, 0, 0, 0]), new Uint8Array([(13 << 3) | 5, 0, 0, 0, 0])]})).appended).toBe(true);
    expect(appendSenseVoiceArgMaxNode(new Uint8Array([0x00, 0x01])).appended).toBe(false);
    expect(appendSenseVoiceArgMaxNode(new Uint8Array([(20 << 3) | 3, 0])).appended).toBe(false);
    expect(appendSenseVoiceArgMaxNode(new Uint8Array([0x08, 0x80, 0x80, 0x80])).appended).toBe(false);

    const tokens = ['<blk>', '<|en|>', '\u2581Hello', '\u2581world', '!'];
    const ids = [1, 0, 2, 2, 0, 3, 4, 0];
    const logits = new Float32Array(ids.length * tokens.length).fill(-10);
    ids.forEach((id, t) => { logits[t * tokens.length + id] = 5; });
    expect(decodeSenseVoiceTokenIds(BigInt64Array.from(ids, BigInt), ids.length, tokens, {audioDurationMs: 600}))
      .toEqual(decodeSenseVoiceLogits(logits, ids.length, tokens.length, tokens, {audioDurationMs: 600}));
    expect(decodeSenseVoiceTokenIds([], 0, tokens, {audioDurationMs: 0})).toEqual({text: '', words: [], segments: []});

    let calls = 0;
    const ort = {
      env: {wasm: {numThreads: 1}},
      Tensor: class { constructor(public type: string, public data: any, public dims: readonly number[]) {} dispose = vi.fn(); },
      InferenceSession: {create: vi.fn(async () => {
        calls += 1;
        if (calls === 1) throw new Error('ArgMax unsupported');
        return {run: async () => ({__fr_sv_argmax: {data: BigInt64Array.from([1n, 2n]), dims: [1, 2], dispose: vi.fn()}}), release: vi.fn(async () => undefined)};
      })},
    };
    const sess = await createSenseVoiceSession({
      modelBytes: mk({includeMeta: true}),
      tokensText: '<blk> 0\n<|en|> 1\n\u2581Hi 2\n',
      ort: ort as any,
      resolveWasmPaths: () => ({mjs: '/ort.mjs', wasm: '/ort.wasm'}),
    });
    expect(ort.InferenceSession.create).toHaveBeenCalledTimes(2);
    expect((await sess.transcribe(new Float32Array(1600).fill(0.1), 'en')).text).toBe('Hi');
    await sess.dispose();

    // Cover protobuf edge cases for appendSenseVoiceArgMaxNode and 1D/fallback argmax output dims
    const svBytes = (arr: number[]) => new Uint8Array(arr);
    const enc = new TextEncoder();
    const pbStr = (num: number, s: string) => { const b = enc.encode(s); return [(num << 3) | 2, b.length, ...b]; };
    const pbVar = (num: number, v: number) => [(num << 3) | 0, v];
    const pbMsg = (num: number, body: number[]) => [(num << 3) | 2, body.length, ...body];
    for (const raw of [
      svBytes([0x08, 0x80, 0x80]), // truncated varint
      svBytes([0x01]), // field number === 0
      svBytes([0x0a, 0x05, 0x01]), // length overflow
      svBytes([0x0b]), // unknown wire type 3
      svBytes([0x09, 0x01]), // fixed64 overflow
      svBytes([...pbMsg(8, [0x0b])]), // bad opset submessage
      svBytes([...pbMsg(8, pbStr(1, 'ai.onnx'))]), // missing opset version
      svBytes([...pbMsg(8, [...pbStr(1, 'ai.onnx'), 0x10, 0x80, 0x80])]), // bad opset varint
      svBytes([...pbMsg(8, [...pbStr(1, 'ai.onnx'), 0x10, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01])]), // opset varint >35 bits
      svBytes([...pbMsg(8, [...pbStr(1, 'com.other'), ...pbVar(2, 1)])]), // non-default domain -> no opset
      svBytes([...pbMsg(8, pbVar(2, 13)), ...pbMsg(7, [0x0b])]), // bad graph submessage
      svBytes([...pbMsg(8, pbVar(2, 13)), ...pbMsg(7, pbMsg(12, [0x0b]))]), // bad valueInfo submessage
      svBytes([...pbMsg(8, pbVar(2, 13)), ...pbMsg(7, pbMsg(12, pbMsg(2, [])))]), // missing output name
    ]) {
      expect(appendSenseVoiceArgMaxNode(raw).appended).toBe(false);
    }
    const validWithFixed = svBytes([
      0x09, 0, 0, 0, 0, 0, 0, 0, 0, // wire 1
      0x0d, 0, 0, 0, 0, // wire 5
      ...pbMsg(8, [...pbStr(1, 'com.other'), ...pbVar(2, 1)]),
      ...pbMsg(8, [...pbStr(1, 'ai.onnx'), ...pbVar(2, 13)]),
      ...pbMsg(7, pbMsg(12, pbStr(1, 'logits'))),
    ]);
    expect(appendSenseVoiceArgMaxNode(validWithFixed).appended).toBe(true);

    // 1D argmax dims & missing dims fallback
    const argmaxShapes: Array<readonly number[] | undefined> = [[5], undefined];
    const shapeOrt = {
      env: {wasm: {numThreads: 1}},
      Tensor: class { constructor(public type: string, public data: any, public dims: readonly number[]) {} dispose = vi.fn(); },
      InferenceSession: {create: vi.fn(async () => ({
        run: async () => ({__fr_sv_argmax: {data: BigInt64Array.from([0n, 0n, 1n, 1n, 2n]), dims: argmaxShapes.shift(), dispose: vi.fn()}}),
        release: vi.fn(async () => undefined),
      }))},
    };
    const shapeSess = await createSenseVoiceSession({
      modelBytes: mk({includeMeta: true}),
      tokensText: '<blk> 0\n<|en|> 1\n\u2581Hi 2\n',
      ort: shapeOrt as any,
      resolveWasmPaths: () => ({mjs: '/ort.mjs', wasm: '/ort.wasm'}),
    });
    expect((await shapeSess.transcribe(new Float32Array(1600).fill(0.1), 'en')).text).toBe('Hi');
    expect((await shapeSess.transcribe(new Float32Array(1600).fill(0.1), 'en')).text).toBe('Hi');
    await shapeSess.dispose();
  });
});
