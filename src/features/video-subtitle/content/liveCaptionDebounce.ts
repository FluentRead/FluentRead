/**
 * @file src/features/video-subtitle/content/liveCaptionDebounce.ts
 * 文件职责：为 YouTube 直播等逐词递增字幕提供纯函数防抖策略与直播态判定。
 * 主要内容：识别递增前缀与句末强标点，在直播递增前缀期间合并等待 280ms 且总等待不超过 650ms；遇到句末标点或非前缀换句时立即放行；普通点播视频保持原有稳定窗口与最大等待上限；同时提供轻量无副作用的直播播放器判定函数。
 * 模块边界：不持有计时器、缓存或全局订阅，仅接收文本、时间戳与只读播放器/媒体引用，由 runtime 编排定时器生命周期。
 */
import {normalizeVideoCaptionText} from './subtitleLogic';

export const LIVE_CAPTION_SETTLE_MS = 280;
export const LIVE_CAPTION_MAX_WAIT_MS = 650;

const SENTENCE_END_PUNCTUATION_RE = /[.!?。！？…]["'”’)\]]*$/u;

export interface CaptionStabilityDecision {
  readonly delayMs: number;
  readonly resetStartedAt: boolean;
}

export interface CaptionStabilityInput {
  readonly previousSource: string;
  readonly nextSource: string;
  readonly startedAtMs: number | undefined;
  readonly nowMs: number;
  readonly isYoutubeLive: boolean;
  readonly baseStabilityMs: number;
  readonly baseMaxWaitMs: number;
}

/** 判定文本是否以句末强标点结束，便于直播字幕在完整句子收尾时立即触发翻译。 */
export function endsWithSentencePunctuation(text: string): boolean {
  return SENTENCE_END_PUNCTUATION_RE.test(text.trim());
}

/** 判定新字幕是否为上一条可见字幕的递增前缀（忽略空白与大小写差异）。 */
export function isGrowingCaptionPrefix(previous: string, next: string): boolean {
  const prevNorm = normalizeVideoCaptionText(previous).toLocaleLowerCase();
  const nextNorm = normalizeVideoCaptionText(next).toLocaleLowerCase();
  return prevNorm.length > 0 && nextNorm.length > prevNorm.length && nextNorm.startsWith(prevNorm);
}

/** 判断当前 YouTube 播放器是否处于直播流（ytp-live 标记或无限时长媒体）。 */
export function isYoutubeLivePlayer(
  player: Pick<Element, 'classList'> | null | undefined,
  video: Pick<HTMLMediaElement, 'duration'> | null | undefined,
): boolean {
  return Boolean(player?.classList?.contains('ytp-live')) || video?.duration === Infinity;
}

/** 计算下一次字幕稳定等待时长；直播递增前缀有界防抖 <= 650ms，句末或换句立即冲洗。 */
export function resolveCaptionStabilityDelay(input: CaptionStabilityInput): CaptionStabilityDecision {
  const elapsed = input.startedAtMs === undefined ? 0 : Math.max(0, input.nowMs - input.startedAtMs);
  if (!input.isYoutubeLive) {
    return {
      delayMs: Math.min(input.baseStabilityMs, Math.max(0, input.baseMaxWaitMs - elapsed)),
      resetStartedAt: input.startedAtMs === undefined,
    };
  }
  if (endsWithSentencePunctuation(input.nextSource)) {
    return {delayMs: 0, resetStartedAt: true};
  }
  if (input.previousSource && !isGrowingCaptionPrefix(input.previousSource, input.nextSource)) {
    return {delayMs: 0, resetStartedAt: true};
  }
  const remaining = Math.max(0, LIVE_CAPTION_MAX_WAIT_MS - elapsed);
  return {
    delayMs: Math.min(LIVE_CAPTION_SETTLE_MS, remaining),
    resetStartedAt: input.startedAtMs === undefined,
  };
}
