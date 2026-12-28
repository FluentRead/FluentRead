/**
 * @file src/features/video-subtitle/content/sentenceTimeline.ts
 * 文件职责：把已有视频字幕的原文 cue 聚合为带可靠音频范围的句子学习材料。
 * 主要内容：聚合前去重连续完全重复的 cue，仅在原始 cue 边界识别多语言句末标点与常见闭合括号，先判完整句末再判超限以避免完整长句误标片段，优化无空格脚本及中日文标点数字衔接，以时间、长度、数量和静音间隔限制连续段；保留语境和源索引，并提供重叠安全的播放查句快照。
 * 模块边界：不生成译文或 cue 子时间，不调用播放器、网络或存储；快照仅在字幕材料改变时重建，公开数组查询仍反映调用时的内容。
 */
import type {VideoSubtitleCue} from './youtubeSubtitleData';
import {
  hasVideoCaptionSpeakerChevron,
  isPureNonSpeechCaption,
  stripVideoCaptionSpeakerChevrons,
} from './subtitleLogic';

export type VideoSentenceBoundary = 'punctuation' | 'gap' | 'limit' | 'end';

export interface VideoSentence {
  id: string;
  text: string;
  startMs: number;
  endMs: number;
  /** 原始输入数组索引，译文必须按该映射取值，不能按翻译返回顺序推断时间。 */
  cueIndices: number[];
  previousText: string;
  nextText: string;
  boundary: VideoSentenceBoundary;
  complete: boolean;
}

export interface VideoSentenceTimelineOptions {
  maxDurationMs: number;
  maxCharacters: number;
  maxCues: number;
  maxGapMs: number;
}

export interface VideoSentenceTimeIndex {
  /** 返回快照原数组中的位置；间隙或没有命中时返回 -1。 */
  findIndexAtTime(currentMs: number): number;
  findAtTime(currentMs: number): VideoSentence | null;
}

const DEFAULT_LIMITS: VideoSentenceTimelineOptions = {
  maxDurationMs: 20_000,
  maxCharacters: 420,
  maxCues: 24,
  maxGapMs: 1_500,
};

function normalizedLimit(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

const UNSPACED_SCRIPTS = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\u30FC\\u30FB\\u3005\\p{Script=Thai}\\p{Script=Lao}\\p{Script=Khmer}\\p{Script=Myanmar}';
const UNSPACED_END = new RegExp(`[${UNSPACED_SCRIPTS}]$`, 'u');
const UNSPACED_START = new RegExp(`^[${UNSPACED_SCRIPTS}]`, 'u');
const CJK_PUNCTUATION_END = /[、。！？，；：（）《》【】「」『』]$/u;
const CJK_PUNCTUATION_START = /^[、。！？，；：（）《》【】「」『』]/u;

function hasSentenceEnd(text: string): boolean {
  const withoutClosingQuotes = text.replace(/[\s"'”’»」』）)\]】》〉〕}›]+$/u, '');
  // 字幕只给出了整 cue 时间；一个 cue 即使包含多句也不能杜撰词级时间。
  if (!/[.!?。！？؟۔।॥…⁉⁈‼⁇]$/u.test(withoutClosingQuotes)) return false;
  // 常见称谓/缩写和孤立首字母的点不能证明完整句，等后续 cue 再闭合。
  return !/(?:\b(?:mr|mrs|ms|dr|prof|sr|jr|vs|etc|e\.g|i\.e)|(?<!['’&])\b[A-Za-z])\.$/iu.test(withoutClosingQuotes);
}

export function normalizeVideoSentenceCueText(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

export function joinVideoSentenceCueText(left: string, right: string): string {
  // 无空格文字、中日文标点及无空格文字与数字相邻时直接衔接；其余文字用空格接回字幕换行。
  const noSpace = (UNSPACED_END.test(left) && (UNSPACED_START.test(right) || /^\d/u.test(right)))
    || (/\d$/u.test(left) && UNSPACED_START.test(right))
    || CJK_PUNCTUATION_END.test(left)
    || CJK_PUNCTUATION_START.test(right);
  return left + (noSpace ? '' : ' ') + right;
}

/** 保守聚合原字幕；超长单 cue 保持原子材料，不伪造它的内部时间点。 */
export function buildVideoSentenceTimeline(
  cues: readonly VideoSubtitleCue[],
  options: Partial<VideoSentenceTimelineOptions> = {},
): VideoSentence[] {
  const limits = {
    maxDurationMs: normalizedLimit(options.maxDurationMs, DEFAULT_LIMITS.maxDurationMs),
    maxCharacters: normalizedLimit(options.maxCharacters, DEFAULT_LIMITS.maxCharacters),
    maxCues: normalizedLimit(options.maxCues, DEFAULT_LIMITS.maxCues),
    maxGapMs: normalizedLimit(options.maxGapMs, DEFAULT_LIMITS.maxGapMs),
  };
  const sorted = cues.map((cue, index) => ({...cue, index, text: normalizeVideoSentenceCueText(cue.text)}))
    .filter(cue => cue.text && Number.isFinite(cue.startMs) && cue.startMs >= 0
      && Number.isFinite(cue.durationMs) && cue.durationMs > 0 && Number.isFinite(cue.startMs + cue.durationMs))
    .sort((left, right) => left.startMs - right.startMs || left.index - right.index);
  const ordered = sorted.filter((cue, index) => {
    if (index === 0) return true;
    const previous = sorted[index - 1];
    return !(cue.startMs === previous.startMs && cue.durationMs === previous.durationMs && cue.text === previous.text);
  });
  const result: VideoSentence[] = [];
  let current: VideoSentence | null = null;
  const flush = (boundary: VideoSentenceBoundary): void => {
    if (!current) return;
    let fingerprint = 2166136261;
    for (const character of current.text) fingerprint = Math.imul(fingerprint ^ character.codePointAt(0)!, 16777619);
    current.id = `sentence:${current.cueIndices.join(',')}:${current.startMs}:${current.endMs}:${(fingerprint >>> 0).toString(36)}`;
    current.boundary = boundary;
    current.complete = boundary === 'punctuation';
    result.push(current);
    current = null;
  };
  for (const cue of ordered) {
    const endMs = cue.startMs + cue.durationMs;
    let joined = cue.text;
    if (current) {
      joined = joinVideoSentenceCueText(current.text, cue.text);
      if (cue.startMs - current.endMs > limits.maxGapMs) flush('gap');
      else if (Math.max(current.endMs, endMs) - current.startMs > limits.maxDurationMs
        || joined.length > limits.maxCharacters || current.cueIndices.length >= limits.maxCues) flush('limit');
    }
    if (!current) {
      current = {
        id: '',
        text: cue.text,
        startMs: cue.startMs,
        endMs,
        cueIndices: [cue.index],
        previousText: '',
        nextText: '',
        boundary: 'end',
        complete: false,
      };
    } else {
      current.text = joined;
      current.endMs = Math.max(current.endMs, endMs);
      current.cueIndices.push(cue.index);
    }
    if (hasSentenceEnd(cue.text)) flush('punctuation');
    else if (current.endMs - current.startMs > limits.maxDurationMs || current.text.length > limits.maxCharacters
      || current.cueIndices.length > limits.maxCues) flush('limit');
  }
  flush('end');
  result.forEach((sentence, index) => {
    sentence.previousText = result[index - 1]?.text || '';
    sentence.nextText = result[index + 1]?.text || '';
  });
  return result;
}

function isWhisperContinuation(left: VideoSubtitleCue, right: VideoSubtitleCue, length: number): boolean {
  const gap = right.startMs - left.startMs - left.durationMs;
  if (gap < 0) return false;
  const duration = right.startMs + right.durationMs - left.startMs;
  // 识别器也会在长句尾部切出很短的一段（“what I want” / “to talk about.”）。
  // 仅接回紧邻且收句的尾段，不跨越明显停顿或后续另一句。
  if (gap <= 200 && duration <= 12500 && length <= 128 && right.durationMs <= 3000 && right.text.length <= 32
    && /\p{Ll}$/u.test(left.text) && /^(?:\p{Ll}|I\b)[^.!?]*[.!?]$/u.test(right.text)) return true;
  // “Ask not” 后可能特意留有较长的停顿。
  return gap <= 1100 && duration <= 7500 && length <= 90 && left.durationMs <= 2500 && left.text.length <= 24
    && /(?:\b(?:not|cannot|never|the|to|of)|n['’]t|不要|不能|不应该|不應該)$/iu.test(left.text)
    && /^(?:\p{Ll}|\p{Script=Han}|What\b|How\b|Where\b|When\b|Why\b|Who\b)/u.test(right.text);
}

// 两个语音区间共用译文，不填满中间的静音，也不改下载、学习或仅原文使用的识别结果。
function joinWhisperFragments(cues: readonly VideoSubtitleCue[]) {
  const byCue = new Map<VideoSubtitleCue, VideoSubtitleCue>();
  // 播放保留两个时间段，但给翻译器的相邻句参考只记一次，否则模型会把重复行当成两句话。
  const context: VideoSubtitleCue[] = [];
  for (let i = 0; i < cues.length; i++) {
    const left = cues[i], right = cues[i + 1];
    if (right) {
      const text = joinVideoSentenceCueText(left.text, right.text);
      if (isWhisperContinuation(left, right, text.length)) {
        byCue.set(left, {...left, text});
        byCue.set(right, {...right, text});
        context.push({text, startMs: left.startMs, durationMs: right.startMs + right.durationMs - left.startMs});
        i++;
        continue;
      }
    }
    context.push(left);
  }
  return {phrases: cues.map(cue => byCue.get(cue) ?? cue), byCue, context};
}

/** 自动字幕按时间换行，常把一个短语切成两半。翻译按完整短句合并，跳过非语音标签并在 `>>` 说话人切换处断句，播放器仍按原 cue 匹配。 */
export function buildAsrTranslationTrack(cues: readonly VideoSubtitleCue[], source: 'youtube' | 'whisper' = 'youtube') {
  if (source === 'whisper') return joinWhisperFragments(cues);
  const byCue = new Map<VideoSubtitleCue, VideoSubtitleCue>();
  const speechSegments: VideoSubtitleCue[][] = [];
  let currentSegment: VideoSubtitleCue[] = [];
  const flushSegment = () => {
    if (currentSegment.length > 0) {
      speechSegments.push(currentSegment);
      currentSegment = [];
    }
  };
  for (const cue of cues) {
    if (isPureNonSpeechCaption(cue.text)) {
      flushSegment();
      continue;
    }
    if (hasVideoCaptionSpeakerChevron(cue.text)) flushSegment();
    currentSegment.push(cue);
  }
  flushSegment();

  const phrases: VideoSubtitleCue[] = [];
  for (const segment of speechSegments) {
    const cleanedSegment = segment.map(cue => ({...cue, text: stripVideoCaptionSpeakerChevrons(cue.text)}));
    const timeline = buildVideoSentenceTimeline(cleanedSegment, {
      maxGapMs: 900, maxDurationMs: 10_000, maxCharacters: 160, maxCues: 8,
    });
    for (const {text, startMs, endMs, cueIndices} of timeline) {
      if (cueIndices.length === 1) {
        const original = segment[cueIndices[0]!]!;
        const cleanedText = cleanedSegment[cueIndices[0]!]!.text;
        const phrase = cleanedText === original.text ? original : {...original, text: cleanedText};
        if (phrase !== original) byCue.set(original, phrase);
        phrases.push(phrase);
        continue;
      }
      const phrase = {text, startMs, durationMs: endMs - startMs};
      phrases.push(phrase);
      for (const index of cueIndices) {
        byCue.set(segment[index]!, phrase);
      }
    }
  }
  return {phrases, byCue, context: phrases};
}

/**
 * 按调用时的数组顺序和时间范围创建快照；原数组可继续编辑，编辑后应重建索引。
 * 起点二分后按最大终点树寻找最近仍覆盖当前时刻的范围，避免长重叠 cue 导致退化为全表回扫。
 */
export function createVideoSentenceTimeIndex(sentences: readonly VideoSentence[]): VideoSentenceTimeIndex {
  const snapshot = Array.from(sentences);
  const ordered = snapshot.map((sentence, index) => ({index, startMs: sentence.startMs, endMs: sentence.endMs}))
    .filter(sentence => sentence.startMs < sentence.endMs)
    .sort((left, right) => left.startMs - right.startMs || left.index - right.index);
  let base = 1;
  while (base < ordered.length) base *= 2;
  const maxEnd = new Float64Array(base * 2).fill(-Infinity);
  ordered.forEach((sentence, index) => { maxEnd[base + index] = sentence.endMs; });
  for (let node = base - 1; node > 0; node -= 1) maxEnd[node] = Math.max(maxEnd[node * 2], maxEnd[node * 2 + 1]);

  const findIndexAtTime = (currentMs: number): number => {
    let low = 0;
    let high = ordered.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (ordered[middle].startMs <= currentMs) low = middle + 1;
      else high = middle;
    }
    if (low === 0) return -1;
    let node = base + low - 1;
    if (maxEnd[node] > currentMs) return ordered[low - 1].index;
    // 只查看此前的兄弟区间；最大终点已经结束的整段无需逐句检查。
    while (node > 1) {
      if (node % 2 === 1 && maxEnd[node - 1] > currentMs) {
        node -= 1;
        while (node < base) {
          node = node * 2 + 1;
          if (maxEnd[node] <= currentMs) node -= 1;
        }
        return ordered[node - base].index;
      }
      node = Math.floor(node / 2);
    }
    return -1;
  };
  return {findIndexAtTime, findAtTime: currentMs => {
    const index = findIndexAtTime(currentMs);
    return index === -1 ? null : snapshot[index];
  }};
}
