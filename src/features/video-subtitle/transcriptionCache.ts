/**
 * @file src/features/video-subtitle/transcriptionCache.ts
 * 文件职责：定义视频 AI 字幕缓存的纯协议、稳定身份和完整 cue 规范化规则。
 * 主要内容：生成 status/media、poster 或稳定 direct source key，隔离识别方式/本机端点/模型/视频源语言/识别策略版本，避免复用旧版固定语言的字幕，并拒绝临时地址与 partial cue。
 * 模块边界：只依赖纯视频字幕数据和模型归一化，不导入 Dexie、浏览器 API、后台 runtime 或音频数据。
 */
import type {VideoSubtitleCue} from '@/src/features/video-subtitle/content/youtubeSubtitleData';
import {normalizeVideoAiSubtitleTimeline} from '@/src/features/video-subtitle/content/video-ai/cueTimeline';
import {isDegenerateVideoTranscript, normalizeVideoLocalTranscriptionModel, type VideoLocalTranscriptionModel} from '@/src/features/video-subtitle/transcription';
import {NATIVE_QWEN_ASR_MODEL} from '@/src/core/messaging/video';
import {normalizeNativeAsrBaseUrl} from '@/src/core/config/nativeAsr';

export const VIDEO_AI_SUBTITLE_CACHE_GET_MESSAGE = 'fluentReadGetVideoAiSubtitleCache' as const;
export const VIDEO_AI_SUBTITLE_CACHE_SET_MESSAGE = 'fluentReadSetVideoAiSubtitleCache' as const;
export const VIDEO_AI_SUBTITLE_CACHE_STATS_MESSAGE = 'fluentReadGetVideoAiSubtitleCacheStats' as const;
export const VIDEO_AI_SUBTITLE_CACHE_CLEAR_MESSAGE = 'fluentReadClearVideoAiSubtitleCache' as const;
// 逐窗语言检测及 Base/Small 解码容量变化后，旧版固定语言结果必须重新识别。
export const VIDEO_AI_SUBTITLE_CACHE_SCHEMA_FINGERPRINT = 'video-ai-cues-v2' as const;
export const VIDEO_AI_SUBTITLE_CACHE_MAX_CUES = 12_000 as const;

const LOCAL_MEDIA_FINGERPRINT_SAMPLE_BYTES = 64 * 1024;
const EPHEMERAL_MEDIA_QUERY_PARAMS = new Set([
  'expires',
  'expire',
  'signature',
  'sig',
  'key-pair-id',
  'policy',
  'token',
  'access_token',
  'auth_token',
  'id_token',
  'hdnts',
  'hdnea',
  'awsaccesskeyid',
  'ossaccesskeyid',
  'googleaccessid',
  'wssecret',
  'wstime',
  'cf-signature',
  'cf-policy',
  'cf-key-pair-id',
  'x-signature',
  'x-expires',
  'x-token',
  'auth',
  'st',
  'hmac',
  'verify',
]);
const EPHEMERAL_MEDIA_QUERY_PREFIXES = ['x-amz-', 'x-goog-', 'x-ms-'] as const;

export interface VideoAiSubtitleCacheSetOptions {
  partial?: boolean;
}

export interface VideoAiSubtitleCacheGetOptions {
  includePartial?: boolean;
}

export interface VideoAiSubtitleCacheSource {
  tweetId?: unknown;
  statusUrl?: unknown;
  tweetUrl?: unknown;
  mediaId?: unknown;
  videoIndex?: unknown;
  poster?: unknown;
  directSource?: unknown;
}

export interface VideoAiSubtitleCacheIdentity {
  videoKey: string;
  model: VideoLocalTranscriptionModel | typeof NATIVE_QWEN_ASR_MODEL;
  sourceLanguage: string;
  schemaFingerprint: typeof VIDEO_AI_SUBTITLE_CACHE_SCHEMA_FINGERPRINT | 'video-native-qwen-text-v1';
  provider?: 'native-qwen';
  nativeBaseUrl?: string;
}

export interface VideoAiSubtitleCacheRequest {
  source: VideoAiSubtitleCacheSource;
  model?: unknown;
  sourceLanguage?: unknown;
  videoSourceLanguage?: unknown;
  provider?: unknown;
  nativeBaseUrl?: unknown;
}

function normalizedText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function stableUrl(value: unknown): string {
  const raw = normalizedText(value);
  if (!raw || /^(?:blob|data):/iu.test(raw)) return '';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return `${url.origin}${url.pathname}`;
  } catch {
    return '';
  }
}

function isEphemeralQueryParam(name: string): boolean {
  const lower = name.toLowerCase();
  return EPHEMERAL_MEDIA_QUERY_PARAMS.has(lower)
    || EPHEMERAL_MEDIA_QUERY_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/**
 * 归一化用于 HTML 媒体缓存摘要的 HTTP(S) 地址：去除 hash 与常见签名/过期查询参数，
 * 并对剩余参数排序，使同一媒体在 CDN 签名轮换后继续命中缓存，同时保留 id 等业务参数。
 */
export function normalizeCacheMediaUrl(value: unknown): string {
  const raw = normalizedText(value);
  if (!raw || /^(?:blob|data):/iu.test(raw)) return '';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      if (isEphemeralQueryParam(key)) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    return url.toString();
  } catch {
    return '';
  }
}

function isEphemeralVideoCacheKey(videoKey: string): boolean {
  return /^(?:media:)?(?:blob|data|stream):/iu.test(videoKey);
}

function mediaIdFromUrl(value: unknown): string {
  return stableUrl(value).match(/(?:ext_tw_video|amplify_video|tweet_video)(?:_thumb)?\/(\d+)/iu)?.[1] || '';
}

function tweetIdFromUrl(value: unknown): string {
  return stableUrl(value).match(/\/(?:status|statuses)\/(\d+)(?:\/|$)/iu)?.[1] || '';
}

export function buildVideoAiSubtitleVideoKey(source: VideoAiSubtitleCacheSource): string | null {
  const tweetId = normalizedText(source.tweetId) || tweetIdFromUrl(source.statusUrl) || tweetIdFromUrl(source.tweetUrl);
  const mediaId = normalizedText(source.mediaId) || mediaIdFromUrl(source.directSource) || mediaIdFromUrl(source.poster);
  if (mediaId) return `media:${mediaId}`;
  const poster = stableUrl(source.poster);
  if (poster) return `poster:${poster}`;
  const directSource = stableUrl(source.directSource);
  if (directSource) return `source:${directSource}`;
  const videoIndex = normalizedText(source.videoIndex);
  return tweetId && videoIndex ? `tweet:${tweetId}:video:${videoIndex}` : null;
}

function sourceLanguage(value: unknown): string {
  const normalized = normalizedText(value).toLocaleLowerCase();
  return normalized.slice(0, 32) || 'auto';
}

export function buildVideoAiSubtitleCacheIdentity(request: VideoAiSubtitleCacheRequest): VideoAiSubtitleCacheIdentity | null {
  const videoKey = buildVideoAiSubtitleVideoKey(request.source);
  if (!videoKey || isEphemeralVideoCacheKey(videoKey)) return null;
  if (request.provider === 'native-qwen') {
    const nativeBaseUrl = normalizeNativeAsrBaseUrl(request.nativeBaseUrl);
    if (request.model !== NATIVE_QWEN_ASR_MODEL || !nativeBaseUrl) return null;
    return {videoKey, model: NATIVE_QWEN_ASR_MODEL, provider: 'native-qwen', nativeBaseUrl,
      sourceLanguage: sourceLanguage(request.videoSourceLanguage ?? request.sourceLanguage), schemaFingerprint: 'video-native-qwen-text-v1'};
  }
  if (request.provider !== undefined && request.provider !== 'browser') return null;
  return {
    videoKey,
    model: normalizeVideoLocalTranscriptionModel(request.model),
    sourceLanguage: sourceLanguage(request.videoSourceLanguage ?? request.sourceLanguage),
    schemaFingerprint: VIDEO_AI_SUBTITLE_CACHE_SCHEMA_FINGERPRINT,
  };
}

export function buildVideoAiSubtitleCacheKey(identity: VideoAiSubtitleCacheIdentity): string {
  if (identity.provider === 'native-qwen') return JSON.stringify([identity.schemaFingerprint, identity.videoKey, identity.model, identity.sourceLanguage, identity.nativeBaseUrl]);
  return [identity.schemaFingerprint, identity.videoKey, identity.model, identity.sourceLanguage].join('|');
}

export function normalizeCompletedVideoAiSubtitleCues(value: unknown): VideoSubtitleCue[] {
  if (!Array.isArray(value) || value.length === 0) return [];
  if (value.length > VIDEO_AI_SUBTITLE_CACHE_MAX_CUES) return [];
  if (value.some((cue) => !cue || typeof cue !== 'object' || (cue as {partial?: unknown}).partial === true
    || isDegenerateVideoTranscript((cue as VideoSubtitleCue).text))) return [];
  const normalized = normalizeVideoAiSubtitleTimeline(value as VideoSubtitleCue[])
    .filter((cue) => Number.isFinite(cue.startMs) && Number.isFinite(cue.durationMs) && cue.text.trim());
  // A bounded cache entry must remain a complete timeline. Silently keeping
  // only the tail would make refresh restore a plausible but incomplete
  // transcript, which is worse than simply rerunning ASR.
  return normalized.map((cue) => structuredClone(cue));
}

function mergeSampleRanges(size: number): Array<[number, number]> {
  if (size <= 0) return [];
  const sample = LOCAL_MEDIA_FINGERPRINT_SAMPLE_BYTES;
  const midStart = Math.max(0, Math.floor((size - sample) / 2));
  const rawRanges: Array<[number, number]> = [
    [0, Math.min(size, sample)],
    [midStart, Math.min(size, midStart + sample)],
    [Math.max(0, size - sample), size],
  ];
  rawRanges.sort((left, right) => left[0] - right[0]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of rawRanges) {
    const previous = merged[merged.length - 1];
    if (previous && start <= previous[1]) previous[1] = Math.max(previous[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

/**
 * 仅采样本地媒体文件头部/中部/尾部各 64 KiB（小文件自动去重合并）并与文件大小一起计算 SHA-256，
 * 避免把整部本地视频读入内存，同时生成稳定的 `local:${size}:${hex}` 缓存指纹。
 */
export async function computeLocalMediaCacheFingerprint(file: Blob): Promise<string> {
  const size = file.size;
  const prefix = new TextEncoder().encode(`${size}:`);
  const ranges = mergeSampleRanges(size);
  const chunks: Uint8Array[] = [];
  let totalBytes = prefix.byteLength;
  for (const [start, end] of ranges) {
    const bytes = new Uint8Array(await file.slice(start, end).arrayBuffer());
    chunks.push(bytes);
    totalBytes += bytes.byteLength;
  }
  const combined = new Uint8Array(totalBytes);
  combined.set(prefix, 0);
  let offset = prefix.byteLength;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const digest = await crypto.subtle.digest('SHA-256', combined);
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `local:${size}:${hex}`;
}
