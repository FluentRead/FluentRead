/**
 * @file src/features/video-subtitle/content/video-ai/cueTimeline.ts
 * 文件职责：合并 AI 字幕 cue、规范化有界时间轴并按 spoken 时间选择当前 cue。
 * 主要内容：处理重叠窗口（先比较时间再比较文本，远离的 cue 跳过分词与 LCS）、短暂时间孔洞、迟到识别元数据和严格播放头可见性，维护 12,000 条有界上限与 O(1) 均摊增量尾部窗口合并器，并为有序与无序数组提供 WeakMap 二分可见性索引。
 * 模块边界：只处理时间轴数据结构，不读取播放器、不触发翻译，也不修改页面 DOM。
 */
import type { VideoTranscriptionWordTiming } from '@/src/core/messaging/video';
import type { VideoSubtitleCue } from '../youtubeSubtitleData';
import {
  areVideoAiTranscriptCorrectionVariants,
  areVideoAiTranscriptTextsRelated,
  mergeVideoAiTranscriptText,
  type VideoAiStabilizedCue,
} from './streamingTranscript';

/**
 * AI 字幕的时间轴策略集中在这个模块，播放器接入层不再自己拼接 cue。
 * 每个分片只允许产生有限数量的 cue，避免识别结果异常时把数组无限推大。
 */
export const VIDEO_AI_CUE_EARLY_TOLERANCE_MS = 80;
// 可见性严格服从 spoken 时间；识别或翻译迟到只影响何时能看到 cue，不能
// 把已说完的旧句延长到后续音频内容上。
export const VIDEO_AI_CUE_LATE_GRACE_MS = 0;
export const VIDEO_AI_CUE_MIN_DURATION_MS = 500;
export const VIDEO_AI_CUE_MERGE_GAP_MS = 500;
export const VIDEO_AI_CUE_GAP_FILL_MS = 560;
export const VIDEO_AI_MAX_CUE_COUNT = 12_000;

type VideoAiTimelineCue = VideoSubtitleCue
  & Partial<Pick<VideoAiStabilizedCue, 'availableAtMs' | 'spokenEndMs'>>
  & { translationAvailableAtMs?: number; words?: VideoTranscriptionWordTiming[] };

function clipCueWords(
  words: readonly VideoTranscriptionWordTiming[] | undefined,
  startMs: number,
  endMs: number,
): VideoTranscriptionWordTiming[] | undefined {
  if (!words || words.length === 0) return undefined;
  const clipped: VideoTranscriptionWordTiming[] = [];
  for (const word of words) {
    if (word.endMs < startMs || word.startMs >= endMs) continue;
    const nextStart = Math.max(startMs, word.startMs);
    const nextEnd = Math.min(endMs, Math.max(nextStart, word.endMs));
    clipped.push({text: word.text, startMs: nextStart, endMs: nextEnd});
  }
  return clipped.length > 0 ? clipped : undefined;
}

function mergeCueWords(
  previousWords: readonly VideoTranscriptionWordTiming[] | undefined,
  nextWords: readonly VideoTranscriptionWordTiming[] | undefined,
  startMs: number,
  endMs: number,
  correctionVariant: boolean,
): VideoTranscriptionWordTiming[] | undefined {
  const prevClipped = clipCueWords(previousWords, startMs, endMs);
  const nextClipped = clipCueWords(nextWords, startMs, endMs);
  if (correctionVariant) return nextClipped ?? prevClipped;
  if (!prevClipped) return nextClipped;
  if (!nextClipped) return prevClipped;
  const splitStartMs = nextClipped[0]!.startMs;
  const merged = [...prevClipped.filter((word) => word.startMs < splitStartMs), ...nextClipped];
  return merged;
}

function normalizeCueText(text: string): string {
  return text.replace(/[\s\u3000]+/g, ' ').trim();
}

/** 完整识别完成后立即回放原文；只使用 spoken 时长，不把译文预取当成可用门槛。 */
export function finalizeVideoAiCuesForPlayback(cues: readonly VideoAiStabilizedCue[]): VideoSubtitleCue[] {
  return cues.map(cue => ({
    ...cue,
    startMs: Math.max(0, cue.startMs),
    durationMs: Math.max(1, cue.spokenEndMs - cue.startMs),
    text: normalizeCueText(cue.text),
    availableAtMs: 0,
    translationAvailableAtMs: 0,
  })).filter(cue => cue.text);
}

function getAiCueTranslationAvailableAtMs(cue: VideoSubtitleCue): number {
  const value = (cue as VideoAiTimelineCue).translationAvailableAtMs;
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
}

function getAiCueEndMs(cue: VideoSubtitleCue): number {
  const durationMs = Number.isFinite(cue.durationMs)
    ? Math.max(cue.durationMs, VIDEO_AI_CUE_MIN_DURATION_MS)
    : VIDEO_AI_CUE_MIN_DURATION_MS;
  return cue.startMs + durationMs;
}

function getAiCueAvailableAtMs(cue: VideoSubtitleCue): number {
  const value = (cue as VideoAiTimelineCue).availableAtMs;
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, value)
    : Math.max(0, cue.startMs);
}

function getAiCueSpokenEndMs(cue: VideoSubtitleCue): number {
  const value = (cue as VideoAiTimelineCue).spokenEndMs;
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(cue.startMs, value)
    : getAiCueEndMs(cue);
}

function normalizeVideoAiCueEnd(cue: VideoAiTimelineCue): VideoAiTimelineCue {
  const spokenEndMs = getAiCueSpokenEndMs(cue);
  const words = clipCueWords(cue.words, cue.startMs, spokenEndMs);
  return {
    ...cue,
    durationMs: Math.max(1, spokenEndMs - cue.startMs),
    spokenEndMs,
    ...(words ? {words} : {}),
  };
}

function prepareOrderedVideoAiCues(cues: readonly VideoSubtitleCue[]): VideoAiTimelineCue[] {
  const ordered: VideoAiTimelineCue[] = [];
  let previousStart = -Infinity;
  let isSorted = true;
  for (let i = 0; i < cues.length; i += 1) {
    const cue = cues[i]!;
    if (!Number.isFinite(cue.startMs) || typeof cue.text !== 'string' || !cue.text.trim()) continue;
    const startMs = Math.max(0, cue.startMs);
    if (startMs < previousStart) isSorted = false;
    previousStart = startMs;
    ordered.push({
      ...cue,
      startMs,
      durationMs: Number.isFinite(cue.durationMs)
        ? Math.max(VIDEO_AI_CUE_MIN_DURATION_MS, cue.durationMs)
        : VIDEO_AI_CUE_MIN_DURATION_MS,
      text: normalizeCueText(cue.text),
    });
  }
  if (!isSorted) ordered.sort((left, right) => left.startMs - right.startMs);
  return ordered;
}

/**
 * 将 AI cue 的可见时长收敛到 spoken 时间轴。该操作必须在完整窗口的
 * correction/consolidation 之后执行，否则会让 correction 失去用于判定
 * spoken overlap 的原始 span。native 字幕不调用此 helper，因此保留原生
 * 字幕允许同时出现的合法重叠语义。
 */
export function normalizeVideoAiSubtitleTimeline(cues: VideoSubtitleCue[]): VideoSubtitleCue[] {
  const ordered = prepareOrderedVideoAiCues(cues);

  const result: VideoAiTimelineCue[] = [];
  for (const cue of ordered) {
    const previous = result[result.length - 1];
    if (!previous) {
      result.push(cue);
      continue;
    }

    if (cue.startMs === previous.startMs) {
      // 同一 spoken 起点的独立 AI 结果不可能在时间轴上并列显示；后到结果
      // 是当前窗口对该起点的最新判断，保留它并继续处理后续边界。
      result[result.length - 1] = cue;
      continue;
    }

    const previousSpokenEndMs = getAiCueSpokenEndMs(previous);
    if (cue.startMs < previousSpokenEndMs) {
      const boundedEndMs = Math.max(previous.startMs, cue.startMs);
      const clippedWords = clipCueWords(previous.words, previous.startMs, boundedEndMs);
      const nextPrevious: VideoAiTimelineCue = {
        ...previous,
        durationMs: Math.max(1, boundedEndMs - previous.startMs),
        spokenEndMs: boundedEndMs,
      };
      if (clippedWords) nextPrevious.words = clippedWords;
      else delete nextPrevious.words;
      result[result.length - 1] = nextPrevious;
    } else if (typeof previous.spokenEndMs === 'number' && Number.isFinite(previous.spokenEndMs)) {
      // 保留 spoken gap：展示时长不能把静音区间重新填回上一句。
      result[result.length - 1] = {
        ...previous,
        durationMs: Math.max(1, previousSpokenEndMs - previous.startMs),
      };
    }

    result.push(cue);
  }

  return result.map(normalizeVideoAiCueEnd).slice(-VIDEO_AI_MAX_CUE_COUNT);
}

/**
 * 合并相邻分片的结果，消除 Whisper 在分片边界重复输出同一句造成的闪烁。
 * 不会把不相关的句子强行合并；重叠时由后一个真实 start 接管时间轴。
 */
export function mergeVideoAiSubtitleCues(cues: VideoSubtitleCue[]): VideoSubtitleCue[] {
  const ordered = prepareOrderedVideoAiCues(cues);

  const result: VideoAiTimelineCue[] = [];
  for (const cue of ordered) {
    const previous = result[result.length - 1];
    if (!previous) {
      result.push(cue);
      continue;
    }

    const previousEndMs = getAiCueEndMs(previous);
    // 时间门与文本门是合取关系：先做数值比较，远离的 cue 不再进入分词与 LCS，结果不变。
    const withinMergeGap = cue.startMs <= previousEndMs + VIDEO_AI_CUE_MERGE_GAP_MS;
    const correctionVariant = withinMergeGap
      && cue.startMs < getAiCueSpokenEndMs(previous)
      && areVideoAiTranscriptCorrectionVariants(previous.text, cue.text);
    if (withinMergeGap && (correctionVariant || areVideoAiTranscriptTextsRelated(previous.text, cue.text))) {
      const startMs = Math.min(previous.startMs, cue.startMs);
      const endMs = Math.max(previousEndMs, getAiCueEndMs(cue));
      const mergedText = correctionVariant ? cue.text : mergeVideoAiTranscriptText(previous.text, cue.text);
      const textChanged = mergedText !== previous.text;
      const mergedWords = mergeCueWords(previous.words, cue.words, startMs, endMs, correctionVariant);
      const nextCue: VideoAiTimelineCue = {
        ...previous,
        ...cue,
        startMs,
        durationMs: Math.max(VIDEO_AI_CUE_MIN_DURATION_MS, endMs - startMs),
        text: mergedText,
        availableAtMs: textChanged
          ? Math.max(getAiCueAvailableAtMs(previous), getAiCueAvailableAtMs(cue))
          : Math.min(getAiCueAvailableAtMs(previous), getAiCueAvailableAtMs(cue)),
        spokenEndMs: Math.max(getAiCueSpokenEndMs(previous), getAiCueSpokenEndMs(cue)),
        translationAvailableAtMs: Math.max(
          getAiCueTranslationAvailableAtMs(previous),
          getAiCueTranslationAvailableAtMs(cue),
        ) || undefined,
      };
      if (mergedWords) nextCue.words = mergedWords;
      else delete nextCue.words;
      result[result.length - 1] = nextCue;
      continue;
    }

    const gapMs = cue.startMs - previousEndMs;
    if (gapMs > 0 && gapMs <= VIDEO_AI_CUE_GAP_FILL_MS) {
      // 时间戳量化可能留下很短的空洞，直接延长上一句可避免字幕闪空。
      previous.durationMs = Math.max(VIDEO_AI_CUE_MIN_DURATION_MS, cue.startMs - previous.startMs);
    }
    if (cue.startMs > previous.startMs && cue.startMs < previousEndMs) {
      previous.durationMs = Math.max(VIDEO_AI_CUE_MIN_DURATION_MS, cue.startMs - previous.startMs);
      if (previous.words) {
        const clipped = clipCueWords(previous.words, previous.startMs, cue.startMs);
        if (clipped) previous.words = clipped;
        else delete previous.words;
      }
    }
    result.push(cue);
  }

  return result.slice(-VIDEO_AI_MAX_CUE_COUNT);
}

const MIN_INCREMENTAL_MERGE_MARGIN_MS = Math.max(
  VIDEO_AI_CUE_MERGE_GAP_MS,
  VIDEO_AI_CUE_GAP_FILL_MS,
  900,
);

export interface IncrementalCueMergerOptions<T extends VideoSubtitleCue = VideoSubtitleCue> {
  /** 可选：在 mergeVideoAiSubtitleCues 之后、consolidate 之前执行映射或过滤。 */
  afterMerge?: (merged: T[]) => T[];
  /** 可选：在 normalizeVideoAiSubtitleTimeline 之前执行修正去重。 */
  consolidate?: (cues: T[]) => T[];
  /** 前缀固化安全余量（ms），至少覆盖 merge gap、gap fill 与 consolidate 起点窗口。 */
  marginMs?: number;
}

export interface IncrementalCueMerger<T extends VideoSubtitleCue = VideoSubtitleCue> {
  /** 仅重算 `[dirtyFromMs - margin, Infinity]` 之后的尾部窗口，已固化前缀 cue 对象严格不变。 */
  merge(cues: readonly T[], dirtyFromMs?: number): T[];
  reset(): void;
}

interface IncrementalPrefixCheckpoint<T extends VideoSubtitleCue = VideoSubtitleCue> {
  readonly prefixLen: number;
  readonly safeAfterMs: number;
  readonly rawMaxStartMs: number;
  readonly rawCountBefore: number;
  readonly rawEndIdx: number;
  readonly rawFirstCue: T | undefined;
  readonly rawEndCue: T | undefined;
  readonly fastEligible: boolean;
}

function isValidRawCue(cue: VideoSubtitleCue): boolean {
  return Number.isFinite(cue.startMs) && typeof cue.text === 'string' && cue.text.trim().length > 0;
}

function getRawCueSpan(cue: VideoSubtitleCue): { startMs: number; endMs: number } {
  const startMs = Math.max(0, cue.startMs);
  const durationMs = Number.isFinite(cue.durationMs)
    ? Math.max(VIDEO_AI_CUE_MIN_DURATION_MS, cue.durationMs)
    : VIDEO_AI_CUE_MIN_DURATION_MS;
  const displayEndMs = startMs + durationMs;
  const spokenEndMs = getAiCueSpokenEndMs({ ...cue, startMs, durationMs });
  return { startMs, endMs: Math.max(displayEndMs, spokenEndMs) };
}

/**
 * 创建增量尾部窗口 cue 合并器。
 * 保持未受 `dirtyFromMs - margin` 影响的已固化前缀 cue 对象不可变，仅对尾部执行
 * `mergeVideoAiSubtitleCues -> afterMerge -> consolidate -> normalizeVideoAiSubtitleTimeline`。
 */
export function createIncrementalCueMerger<T extends VideoSubtitleCue = VideoSubtitleCue>(
  options: IncrementalCueMergerOptions<T> = {},
): IncrementalCueMerger<T> {
  const safeMarginMs = Math.max(MIN_INCREMENTAL_MERGE_MARGIN_MS, options.marginMs ?? MIN_INCREMENTAL_MERGE_MARGIN_MS);
  const { afterMerge, consolidate } = options;

  let finalized: T[] = [];
  let checkpoints: IncrementalPrefixCheckpoint<T>[] = [];

  const runPipeline = (input: T[]): { mergedCount: number; normalized: T[] } => {
    const merged = mergeVideoAiSubtitleCues(input) as T[];
    const afterMerged = afterMerge ? afterMerge(merged) : merged;
    const consolidated = consolidate ? consolidate(afterMerged) : afterMerged;
    const normalized = normalizeVideoAiSubtitleTimeline(consolidated) as T[];
    return { mergedCount: merged.length, normalized };
  };

  const buildCheckpoints = (
    prefixCount: number,
    baseRawCount: number,
    baseRawEndIdx: number,
    rawFirstCue: T | undefined,
    tailRaw: readonly T[],
    tailNormalized: readonly T[],
    fastTail: boolean,
  ): IncrementalPrefixCheckpoint<T>[] => {
    if (tailNormalized.length < 2 || tailRaw.length === 0) return [];
    const spans = tailRaw.map(getRawCueSpan);
    let spansSorted = true;
    for (let i = 1; i < spans.length; i += 1) {
      if (spans[i]!.startMs < spans[i - 1]!.startMs) {
        spansSorted = false;
        break;
      }
    }
    if (!spansSorted) spans.sort((left, right) => left.startMs - right.startMs);
    const fastEligible = fastTail && spansSorted;
    const nextCheckpoints: IncrementalPrefixCheckpoint<T>[] = [];
    let rawPtr = 0;
    let rawMaxEnd = -Infinity;
    let rawMaxStart = -Infinity;
    let outputMaxEnd = -Infinity;
    let runningSafeAfter = -Infinity;

    for (let i = 0; i < tailNormalized.length - 1; i += 1) {
      const current = tailNormalized[i]!;
      const nextStartMs = tailNormalized[i + 1]!.startMs;
      const currentEnd = Math.max(getAiCueEndMs(current), getAiCueSpokenEndMs(current));
      outputMaxEnd = Math.max(outputMaxEnd, currentEnd);

      while (rawPtr < spans.length && spans[rawPtr]!.startMs < nextStartMs) {
        const span = spans[rawPtr]!;
        rawMaxEnd = Math.max(rawMaxEnd, span.endMs);
        rawMaxStart = Math.max(rawMaxStart, span.startMs);
        rawPtr += 1;
      }

      if (rawPtr === 0) continue;
      // 强检查点：前序 raw/output 结束距下一句超过 gap-fill 窗口且起点超出 consolidate 窗口，下一句任意修改均不影响前缀。
      const isGapBoundary = outputMaxEnd + VIDEO_AI_CUE_GAP_FILL_MS < nextStartMs
        && rawMaxEnd + VIDEO_AI_CUE_GAP_FILL_MS < nextStartMs
        && rawMaxStart + safeMarginMs < nextStartMs;
      // 连续语音检查点：无静音停顿时仍可按 dirty 边界推进，但要求下一条 raw cue 起点唯一且远离 dirty 窗口，避免边界反向合并或漏掉同起点长尾 cue。
      const isContinuousBoundary = !isGapBoundary
        && rawPtr < spans.length
        && spans[rawPtr]!.startMs === nextStartMs
        && (rawPtr + 1 >= spans.length || spans[rawPtr + 1]!.startMs > nextStartMs)
        && outputMaxEnd <= nextStartMs
        && rawMaxEnd <= nextStartMs
        && rawMaxStart + safeMarginMs < nextStartMs;
      if (!isGapBoundary && !isContinuousBoundary) continue;

      const candidateSafeAfter = isGapBoundary
        ? Math.max(outputMaxEnd, rawMaxEnd) + safeMarginMs
        : Math.max(outputMaxEnd, rawMaxEnd, spans[rawPtr]!.endMs) + safeMarginMs;
      runningSafeAfter = Math.max(runningSafeAfter, candidateSafeAfter);
      nextCheckpoints.push({
        prefixLen: prefixCount + i + 1,
        safeAfterMs: runningSafeAfter,
        rawMaxStartMs: rawMaxStart,
        rawCountBefore: baseRawCount + rawPtr,
        rawEndIdx: baseRawEndIdx + rawPtr,
        rawFirstCue,
        rawEndCue: fastEligible ? tailRaw[rawPtr - 1] : undefined,
        fastEligible,
      });
    }
    return nextCheckpoints;
  };

  return {
    merge(cues: readonly T[], dirtyFromMs?: number): T[] {
      if (cues.length === 0) {
        finalized = [];
        checkpoints = [];
        return [];
      }

      let useCheckpoints = typeof dirtyFromMs === 'number' && Number.isFinite(dirtyFromMs) && checkpoints.length > 0;
      if (useCheckpoints) {
        const dirtyThreshold = dirtyFromMs!;
        while (checkpoints.length > 0) {
          const top = checkpoints[checkpoints.length - 1]!;
          if (top.safeAfterMs < dirtyThreshold) break;
          checkpoints.pop();
        }
        useCheckpoints = checkpoints.length > 0;
      } else {
        checkpoints = [];
      }

      let active = useCheckpoints ? checkpoints[checkpoints.length - 1]! : null;
      let prefixLen = 0;
      let tailRaw: T[] = [];
      let baseRawCount = 0;
      let baseRawEndIdx = 0;
      let rawFirstCue: T | undefined;
      let fastTail = false;

      if (active) {
        if (
          active.fastEligible
          && active.rawEndIdx > 0
          && active.rawEndIdx <= cues.length
          && cues[0] === active.rawFirstCue
          && cues[active.rawEndIdx - 1] === active.rawEndCue
        ) {
          let tailValid = true;
          let tailNoInvalid = true;
          for (let i = active.rawEndIdx; i < cues.length; i += 1) {
            const cue = cues[i]!;
            if (!isValidRawCue(cue)) {
              tailNoInvalid = false;
              continue;
            }
            if (Math.max(0, cue.startMs) <= active.rawMaxStartMs) {
              tailValid = false;
              break;
            }
            tailRaw.push(cue);
          }
          if (tailValid) {
            prefixLen = active.prefixLen;
            baseRawCount = active.rawCountBefore;
            baseRawEndIdx = active.rawEndIdx;
            rawFirstCue = active.rawFirstCue;
            fastTail = tailNoInvalid;
          } else {
            checkpoints = [];
            active = null;
            tailRaw = [];
          }
        } else {
          let countBefore = 0;
          for (let i = 0; i < cues.length; i += 1) {
            const cue = cues[i]!;
            if (!isValidRawCue(cue)) continue;
            if (Math.max(0, cue.startMs) <= active.rawMaxStartMs) countBefore += 1;
            else tailRaw.push(cue);
          }
          if (countBefore !== active.rawCountBefore) {
            checkpoints = [];
            active = null;
            tailRaw = [];
          } else {
            prefixLen = active.prefixLen;
            baseRawCount = countBefore;
          }
        }
      }

      if (!active) {
        let allValidNoGaps = true;
        for (let i = 0; i < cues.length; i += 1) {
          const cue = cues[i]!;
          if (isValidRawCue(cue)) tailRaw.push(cue);
          else allValidNoGaps = false;
        }
        baseRawEndIdx = 0;
        rawFirstCue = allValidNoGaps ? tailRaw[0] : undefined;
        fastTail = allValidNoGaps;
      }

      const { mergedCount, normalized: tailNormalized } = runPipeline(tailRaw);
      if (prefixLen > 0 && (
        prefixLen + mergedCount > VIDEO_AI_MAX_CUE_COUNT
        || prefixLen + tailNormalized.length > VIDEO_AI_MAX_CUE_COUNT
      )) {
        const allValid: T[] = [];
        for (let i = 0; i < cues.length; i += 1) {
          const cue = cues[i]!;
          if (isValidRawCue(cue)) allValid.push(cue);
        }
        finalized = runPipeline(allValid).normalized;
        checkpoints = [];
        return finalized.slice();
      }

      const tailCheckpoints = !active && tailRaw.length > VIDEO_AI_MAX_CUE_COUNT
        && tailNormalized.length === VIDEO_AI_MAX_CUE_COUNT
        ? []
        : buildCheckpoints(prefixLen, baseRawCount, baseRawEndIdx, rawFirstCue, tailRaw, tailNormalized, fastTail);
      if (active) {
        for (let i = 0; i < tailCheckpoints.length; i += 1) checkpoints.push(tailCheckpoints[i]!);
      } else {
        checkpoints = tailCheckpoints;
      }
      if (prefixLen > 0) {
        finalized.length = prefixLen;
        for (let i = 0; i < tailNormalized.length; i += 1) finalized.push(tailNormalized[i]!);
      } else {
        finalized = tailNormalized;
      }
      return finalized.slice();
    },

    reset(): void {
      finalized = [];
      checkpoints = [];
    },
  };
}

interface SortedAiCueIndex {
  readonly starts: Float64Array;
  readonly spokenEnds: Float64Array;
  readonly maxSpokenEnds: Float64Array;
  readonly availableAtMs: Float64Array;
  readonly indices: Int32Array | null;
}

const sortedAiCueIndexCache = new WeakMap<readonly VideoSubtitleCue[], {length: number; index: SortedAiCueIndex | null}>();

function getSortedAiCueIndex(cues: readonly VideoSubtitleCue[]): SortedAiCueIndex | null {
  const length = cues.length;
  if (length === 0) return null;
  const cached = sortedAiCueIndexCache.get(cues);
  if (cached && cached.length === length) return cached.index;

  let previousStart = -Infinity;
  let isSorted = true;
  let validCount = 0;
  for (let i = 0; i < length; i += 1) {
    const startMs = cues[i]!.startMs;
    if (!Number.isFinite(startMs)) {
      isSorted = false;
      continue;
    }
    validCount += 1;
    if (startMs < previousStart) isSorted = false;
    previousStart = startMs;
  }

  if (validCount === 0) {
    sortedAiCueIndexCache.set(cues, {length, index: null});
    return null;
  }

  let order: Int32Array | null = null;
  if (!isSorted) {
    const validIndices: number[] = [];
    for (let i = 0; i < length; i += 1) {
      if (Number.isFinite(cues[i]!.startMs)) validIndices.push(i);
    }
    validIndices.sort((left, right) => (cues[left]!.startMs - cues[right]!.startMs) || (left - right));
    order = Int32Array.from(validIndices);
  }

  const starts = new Float64Array(validCount);
  const spokenEnds = new Float64Array(validCount);
  const maxSpokenEnds = new Float64Array(validCount);
  const availableAtMs = new Float64Array(validCount);
  let runningMaxEnd = -Infinity;

  for (let i = 0; i < validCount; i += 1) {
    const cue = cues[order ? order[i]! : i]!;
    starts[i] = cue.startMs;
    const spokenEnd = getAiCueSpokenEndMs(cue);
    spokenEnds[i] = spokenEnd;
    if (spokenEnd > runningMaxEnd) runningMaxEnd = spokenEnd;
    maxSpokenEnds[i] = runningMaxEnd;
    availableAtMs[i] = getAiCueAvailableAtMs(cue);
  }

  const index: SortedAiCueIndex = {starts, spokenEnds, maxSpokenEnds, availableAtMs, indices: order};
  sortedAiCueIndexCache.set(cues, {length, index});
  return index;
}

/** 找到当前播放头应显示的最新 cue，而不是让重叠 cue 来回抢占字幕层。 */
export function getVisibleVideoAiCue(
  cues: VideoSubtitleCue[],
  currentMs: number,
  earlyToleranceMs = VIDEO_AI_CUE_EARLY_TOLERANCE_MS,
  lateGraceMs = VIDEO_AI_CUE_LATE_GRACE_MS,
): VideoSubtitleCue | null {
  if (!Number.isFinite(currentMs)) return null;
  const index = getSortedAiCueIndex(cues);
  if (!index) return null;
  const limitStart = currentMs + earlyToleranceMs;
  let low = 0;
  let high = index.starts.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (index.starts[mid]! <= limitStart) low = mid + 1;
    else high = mid;
  }
  let visible: VideoSubtitleCue | null = null;
  let visibleStartMs = -Infinity;
  let visibleAvailableAtMs = -Infinity;
  for (let i = low - 1; i >= 0 && index.maxSpokenEnds[i]! + lateGraceMs > currentMs; i -= 1) {
    const startMs = index.starts[i]!;
    if (visible && startMs < visibleStartMs) break;
    if (currentMs >= index.spokenEnds[i]! + lateGraceMs) continue;
    const available = index.availableAtMs[i]!;
    if (!visible || available >= visibleAvailableAtMs) {
      visible = cues[index.indices ? index.indices[i]! : i]!;
      visibleStartMs = startMs;
      visibleAvailableAtMs = available;
    }
  }
  return visible;
}
