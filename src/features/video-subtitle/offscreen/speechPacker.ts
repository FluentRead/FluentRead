/**
 * @file src/features/video-subtitle/offscreen/speechPacker.ts
 * 文件职责：将 VAD 检测出的语音区间合并、留白、按窗口上限紧致拼接，并维护拼接时间轴与原始时间轴之间的精确映射与字幕切分。
 * 主要内容：纯确定性 TypeScript 实现（零 DOM/ONNX/网络依赖）；支持前后 padMs 留白钳制、短停顿（< minSilenceGapMs）合并、超长语音无损切分、非静音零语音时的音乐/人声演唱旁路保护（RMS >= 0.005 透传原音频，纯静音返回空数组）、分段线性时间戳回映，以及跨拼接缝字幕按词中点或比例安全切分（杜绝跨越被裁静音的拉长字幕）。
 * 模块边界：仅处理 PCM Float32Array 片段打包与字幕时间/文本重映射，不执行 VAD 推理、解码或网络请求。
 */

export const DEFAULT_SPEECH_PACK_SAMPLE_RATE = 16_000;
export const DEFAULT_MIN_SILENCE_GAP_MS = 3_000;
export const DEFAULT_SPEECH_PAD_MS = 400;
export const DEFAULT_MAX_PACKED_WINDOW_MS = 29_000;
export const DEFAULT_BYPASS_RMS_THRESHOLD = 0.005;

const CJK_SCRIPT_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

export interface SpeechTimeRange {
  startMs: number;
  endMs: number;
}

export interface SpeechSplicePiece {
  packedStartMs: number;
  packedEndMs: number;
  sourceStartMs: number;
  sourceEndMs: number;
}

export interface SpeechSpliceMap {
  pieces: SpeechSplicePiece[];
  packedDurationMs: number;
  sourceStartMs: number;
  sourceEndMs: number;
  bypassed?: boolean;
}

export interface PackedSpeechWindow {
  pcm: Float32Array;
  segments: SpeechTimeRange[];
  spliceMap: SpeechSpliceMap;
  sourceStartMs: number;
  sourceEndMs: number;
  strippedSilenceMs: number;
  bypassed: boolean;
}

export interface PackCueWord {
  text: string;
  startMs: number;
  endMs: number;
}

export interface PackCueInput {
  startMs: number;
  endMs: number;
  text: string;
  words?: PackCueWord[];
}

export interface SpeechPackOptions {
  readonly sampleRate?: number;
  readonly sourceOffsetMs?: number;
  readonly minSilenceGapMs?: number;
  readonly padMs?: number;
  readonly maxWindowMs?: number;
  readonly bypassRmsThreshold?: number;
}

interface SampleSpan {
  startSample: number;
  endSample: number;
}

function computeRms(samples: Float32Array): number {
  let sumSquares = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const sample = samples[i]!;
    sumSquares += sample * sample;
  }
  return Math.sqrt(sumSquares / samples.length);
}

function mergePaddedRanges(
  ranges: readonly SpeechTimeRange[],
  sourceDurationMs: number,
  padMs: number,
  minSilenceGapMs: number,
): SpeechTimeRange[] {
  const padded: SpeechTimeRange[] = [];
  for (const range of ranges) {
    if (range.endMs <= range.startMs) continue;
    const startMs = Math.max(0, range.startMs - padMs);
    const endMs = Math.min(sourceDurationMs, range.endMs + padMs);
    if (endMs > startMs) padded.push({ startMs, endMs });
  }
  if (padded.length === 0) return [];
  padded.sort((left, right) => left.startMs - right.startMs || left.endMs - right.endMs);

  const merged: SpeechTimeRange[] = [{ ...padded[0]! }];
  for (let i = 1; i < padded.length; i += 1) {
    const current = merged[merged.length - 1]!;
    const next = padded[i]!;
    // 重叠或间隔小于 minSilenceGapMs 的停顿直接合并，避免切碎自然句间停顿。
    if (next.startMs - current.endMs < minSilenceGapMs) {
      if (next.endMs > current.endMs) current.endMs = next.endMs;
    } else {
      merged.push({ ...next });
    }
  }
  return merged;
}

function buildPackedWindow(
  pcm: Float32Array,
  spans: readonly SampleSpan[],
  sampleRate: number,
  sourceOffsetMs: number,
): PackedSpeechWindow {
  let totalSamples = 0;
  for (const span of spans) totalSamples += span.endSample - span.startSample;

  const packedPcm = new Float32Array(totalSamples);
  const pieces: SpeechSplicePiece[] = [];
  const segments: SpeechTimeRange[] = [];
  let packedCursorSample = 0;

  for (const span of spans) {
    const length = span.endSample - span.startSample;
    packedPcm.set(pcm.subarray(span.startSample, span.endSample), packedCursorSample);
    const packedStartMs = (packedCursorSample / sampleRate) * 1000;
    packedCursorSample += length;
    const packedEndMs = (packedCursorSample / sampleRate) * 1000;
    const sourceStartMs = sourceOffsetMs + (span.startSample / sampleRate) * 1000;
    const sourceEndMs = sourceOffsetMs + (span.endSample / sampleRate) * 1000;
    pieces.push({ packedStartMs, packedEndMs, sourceStartMs, sourceEndMs });
    segments.push({ startMs: packedStartMs, endMs: packedEndMs });
  }

  const packedDurationMs = (totalSamples / sampleRate) * 1000;
  const sourceStartMs = pieces[0]!.sourceStartMs;
  const sourceEndMs = pieces[pieces.length - 1]!.sourceEndMs;
  const strippedSilenceMs = Math.max(0, (sourceEndMs - sourceStartMs) - packedDurationMs);
  return {
    pcm: packedPcm,
    segments,
    spliceMap: {
      pieces,
      packedDurationMs,
      sourceStartMs,
      sourceEndMs,
    },
    sourceStartMs,
    sourceEndMs,
    strippedSilenceMs,
    bypassed: false,
  };
}

/** 将 VAD 语音区间留白合并后打包为不超过 maxWindowMs 的紧致音频窗口，并附带精确拼接映射。 */
export function packSpeechAudioWindows(
  pcm: Float32Array,
  speechRanges: readonly SpeechTimeRange[],
  options: SpeechPackOptions = {},
): PackedSpeechWindow[] {
  if (pcm.length === 0) return [];
  const sampleRate = options.sampleRate ?? DEFAULT_SPEECH_PACK_SAMPLE_RATE;
  const sourceOffsetMs = options.sourceOffsetMs ?? 0;
  const minSilenceGapMs = Math.max(0, options.minSilenceGapMs ?? DEFAULT_MIN_SILENCE_GAP_MS);
  const padMs = Math.max(0, options.padMs ?? DEFAULT_SPEECH_PAD_MS);
  const maxWindowMs = Math.max(1, options.maxWindowMs ?? DEFAULT_MAX_PACKED_WINDOW_MS);
  const bypassRmsThreshold = Math.max(0, options.bypassRmsThreshold ?? DEFAULT_BYPASS_RMS_THRESHOLD);
  const sourceDurationMs = (pcm.length / sampleRate) * 1000;

  const merged = mergePaddedRanges(speechRanges, sourceDurationMs, padMs, minSilenceGapMs);
  if (merged.length === 0) {
    // 演唱/音乐旁路保护：VAD 全过滤但原始音频非静音时整段原样透传；真静音则返回空窗口列表。
    if (computeRms(pcm) < bypassRmsThreshold) return [];
    const sourceStartMs = sourceOffsetMs;
    const sourceEndMs = sourceOffsetMs + sourceDurationMs;
    const identityPiece: SpeechSplicePiece = {
      packedStartMs: 0,
      packedEndMs: sourceDurationMs,
      sourceStartMs,
      sourceEndMs,
    };
    return [{
      pcm: pcm.slice(),
      segments: [{ startMs: 0, endMs: sourceDurationMs }],
      spliceMap: {
        pieces: [identityPiece],
        packedDurationMs: sourceDurationMs,
        sourceStartMs,
        sourceEndMs,
        bypassed: true,
      },
      sourceStartMs,
      sourceEndMs,
      strippedSilenceMs: 0,
      bypassed: true,
    }];
  }

  const maxWindowSamples = Math.max(1, Math.floor((maxWindowMs * sampleRate) / 1000));
  const spans: SampleSpan[] = [];
  for (const range of merged) {
    const startSample = Math.max(0, Math.min(pcm.length, Math.floor((range.startMs * sampleRate) / 1000)));
    const endSample = Math.max(startSample, Math.min(pcm.length, Math.ceil((range.endMs * sampleRate) / 1000)));
    let cursor = startSample;
    while (cursor < endSample) {
      const chunkEnd = Math.min(endSample, cursor + maxWindowSamples);
      spans.push({ startSample: cursor, endSample: chunkEnd });
      cursor = chunkEnd;
    }
  }

  const windows: PackedSpeechWindow[] = [];
  let currentGroup: SampleSpan[] = [];
  let currentSamples = 0;

  for (const span of spans) {
    const spanSamples = span.endSample - span.startSample;
    if (currentGroup.length > 0 && currentSamples + spanSamples > maxWindowSamples) {
      windows.push(buildPackedWindow(pcm, currentGroup, sampleRate, sourceOffsetMs));
      currentGroup = [];
      currentSamples = 0;
    }
    currentGroup.push(span);
    currentSamples += spanSamples;
  }

  windows.push(buildPackedWindow(pcm, currentGroup, sampleRate, sourceOffsetMs));
  return windows;
}

function mapTimestampWithinPiece(packedMs: number, piece: SpeechSplicePiece): number {
  const clamped = Math.max(piece.packedStartMs, Math.min(piece.packedEndMs, packedMs));
  const packedSpan = piece.packedEndMs - piece.packedStartMs;
  if (packedSpan <= 0) return piece.sourceStartMs;
  const ratio = (clamped - piece.packedStartMs) / packedSpan;
  return piece.sourceStartMs + ratio * (piece.sourceEndMs - piece.sourceStartMs);
}

/** 将紧致拼接时间轴上的毫秒位置分段线性映射回原始音频时间轴。 */
export function remapPackedTimestampMs(packedMs: number, spliceMap: SpeechSpliceMap): number {
  const { pieces } = spliceMap;
  if (pieces.length === 0) return spliceMap.sourceStartMs;
  const first = pieces[0]!;
  if (packedMs <= first.packedStartMs) return first.sourceStartMs;
  const last = pieces[pieces.length - 1]!;
  if (packedMs >= last.packedEndMs) return last.sourceEndMs;

  let previous = first;
  for (const piece of pieces) {
    if (packedMs >= piece.packedStartMs && packedMs <= piece.packedEndMs) {
      return mapTimestampWithinPiece(packedMs, piece);
    }
    if (packedMs < piece.packedStartMs) return previous.sourceEndMs;
    previous = piece;
  }
  return last.sourceEndMs;
}

function tokenizeCueText(text: string): { tokens: string[]; separator: string } {
  const trimmed = text.trim();
  if (!trimmed) return { tokens: [], separator: '' };
  if (/\s/u.test(trimmed)) return { tokens: trimmed.split(/\s+/u), separator: ' ' };
  if (CJK_SCRIPT_PATTERN.test(trimmed)) return { tokens: Array.from(trimmed), separator: '' };
  return { tokens: [trimmed], separator: '' };
}

function distanceToPiece(ms: number, piece: SpeechSplicePiece): number {
  if (ms < piece.packedStartMs) return piece.packedStartMs - ms;
  if (ms > piece.packedEndMs) return ms - piece.packedEndMs;
  return 0;
}

function pickNearestPieceIndex(ms: number, pieces: readonly SpeechSplicePiece[]): number {
  let bestIndex = 0;
  let bestDistance = distanceToPiece(ms, pieces[0]!);
  for (let i = 1; i < pieces.length; i += 1) {
    const distance = distanceToPiece(ms, pieces[i]!);
    if (distance < bestDistance) {
      bestDistance = distance;
      bestIndex = i;
    }
  }
  return bestIndex;
}

function remapWordsIntoPiece(words: readonly PackCueWord[], piece: SpeechSplicePiece): PackCueWord[] {
  return words.map(word => ({
    text: word.text,
    startMs: mapTimestampWithinPiece(word.startMs, piece),
    endMs: mapTimestampWithinPiece(word.endMs, piece),
  }));
}

function splitCueWithWords(
  words: readonly PackCueWord[],
  overlappingPieces: readonly SpeechSplicePiece[],
  separator: string,
): PackCueInput[] {
  const buckets: PackCueWord[][] = overlappingPieces.map(() => []);
  for (const word of words) {
    const midpoint = (word.startMs + word.endMs) / 2;
    buckets[pickNearestPieceIndex(midpoint, overlappingPieces)]!.push(word);
  }

  const results: PackCueInput[] = [];
  for (let i = 0; i < overlappingPieces.length; i += 1) {
    const bucket = buckets[i]!;
    if (bucket.length === 0) continue;
    const piece = overlappingPieces[i]!;
    const mappedWords = remapWordsIntoPiece(bucket, piece);
    results.push({
      startMs: mappedWords[0]!.startMs,
      endMs: mappedWords[mappedWords.length - 1]!.endMs,
      text: bucket.map(word => word.text.trim()).filter(Boolean).join(separator),
      words: mappedWords,
    });
  }
  return results;
}

function splitCueProportionally(
  cue: PackCueInput,
  overlappingPieces: readonly SpeechSplicePiece[],
): PackCueInput[] {
  const overlaps = overlappingPieces.map(piece => {
    const overlapStart = Math.max(cue.startMs, piece.packedStartMs);
    const overlapEnd = Math.min(cue.endMs, piece.packedEndMs);
    return {
      piece,
      overlapStart,
      overlapEnd,
      duration: overlapEnd - overlapStart,
    };
  });
  const { tokens, separator } = tokenizeCueText(cue.text);
  if (tokens.length === 0) return [];

  if (tokens.length < overlaps.length) {
    let best = overlaps[0]!;
    for (let i = 1; i < overlaps.length; i += 1) {
      if (overlaps[i]!.duration > best.duration) best = overlaps[i]!;
    }
    return [{
      startMs: mapTimestampWithinPiece(best.overlapStart, best.piece),
      endMs: mapTimestampWithinPiece(best.overlapEnd, best.piece),
      text: tokens.join(separator),
    }];
  }

  const totalDuration = overlaps.reduce((sum, item) => sum + item.duration, 0);
  const results: PackCueInput[] = [];
  let tokenCursor = 0;
  let elapsedDuration = 0;

  for (let i = 0; i < overlaps.length; i += 1) {
    const overlap = overlaps[i]!;
    elapsedDuration += overlap.duration;
    const remainingPieces = overlaps.length - i - 1;
    const nextCursor = i === overlaps.length - 1
      ? tokens.length
      : Math.max(
        tokenCursor + 1,
        Math.min(
          tokens.length - remainingPieces,
          Math.round((elapsedDuration / totalDuration) * tokens.length),
        ),
      );
    results.push({
      startMs: mapTimestampWithinPiece(overlap.overlapStart, overlap.piece),
      endMs: mapTimestampWithinPiece(overlap.overlapEnd, overlap.piece),
      text: tokens.slice(tokenCursor, nextCursor).join(separator),
    });
    tokenCursor = nextCursor;
  }
  return results;
}

/** 将拼接时间轴上的字幕回映到原始时间轴；跨拼接缝字幕会按词中点或时长比例拆分，不跨静音拉伸。 */
export function remapPackedCues(
  cues: readonly PackCueInput[],
  spliceMap: SpeechSpliceMap,
): PackCueInput[] {
  const { pieces } = spliceMap;
  if (pieces.length === 0 || cues.length === 0) return [];

  const remapped: PackCueInput[] = [];
  for (const cue of cues) {
    if (cue.endMs <= cue.startMs) continue;
    const overlapping = pieces.filter(
      piece => piece.packedEndMs > cue.startMs && piece.packedStartMs < cue.endMs,
    );
    if (overlapping.length === 0) continue;

    if (overlapping.length === 1) {
      const piece = overlapping[0]!;
      remapped.push({
        startMs: mapTimestampWithinPiece(cue.startMs, piece),
        endMs: mapTimestampWithinPiece(cue.endMs, piece),
        text: cue.text,
        ...(cue.words ? { words: remapWordsIntoPiece(cue.words, piece) } : {}),
      });
      continue;
    }

    if (cue.words && cue.words.length > 0) {
      const separator = /\s/u.test(cue.text.trim()) ? ' ' : '';
      remapped.push(...splitCueWithWords(cue.words, overlapping, separator));
    } else {
      remapped.push(...splitCueProportionally(cue, overlapping));
    }
  }
  return remapped;
}
