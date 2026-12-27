/**
 * @file src/features/video-subtitle/content/xVideoSubtitleData.ts
 * 文件职责：解析 X 原生 WebVTT/HLS 字幕与时间线中的已公开视频资源，保留字幕与媒体共享的真实时间基准。
 * 主要内容：解析字幕文本、语言 playlist 与 MPEGTS 映射；从有界 video_info 提取同站媒体地址并保留推文 ID 关联，扩展时间线/详情/社区等 GraphQL 操作识别与同站 SPA 页面归属判断，并验证桥接消息与字幕加载条件。
 * 模块边界：仅转换传入的文本和 URL，不发起网络请求、不选择播放器、不改变字幕显示时间。
 */
import {decodeHtmlEntities, type VideoSubtitleCue} from './youtubeSubtitleData';

export {decodeHtmlEntities};

export interface XSubtitleResource {
  url: string;
  offsetMs: number;
  languageCode?: string;
}

export interface ParsedXSubtitleResource {
  cues: VideoSubtitleCue[];
  resources: XSubtitleResource[];
}

const MAX_SUBTITLE_SOURCE_LENGTH = 1_000_000;
const MAX_RESOURCE_URL_LENGTH = 8_192;
const MAX_METADATA_DFS_VISITED = 80_000;
const X_TWEET_ID_PATTERN = /^\d{5,24}$/;
const X_HOST_PATTERN = /^(?:(?:www|mobile)\.)?(?:x|twitter)\.com$/i;
const X_GRAPHQL_VIDEO_METADATA_PATH = /^\/i\/api\/graphql\/[^/]+\/(?:TweetDetail|TweetResultByRestId|TweetResultsByRestIds|HomeTimeline|HomeLatestTimeline|UserTweets|UserTweetsAndReplies|UserMedia|UserHighlightsTweets|Likes|SearchTimeline|Bookmarks|ListLatestTweetsTimeline|ExplorePage|GenericTimelineById|CommunityTweetsTimeline|CommunityMediaTimeline|FocalTweet|ImmersiveMedia|VideoTimeline|TopicLandingPage)$/;
export const X_VIDEO_MEDIA_RESOURCES_MESSAGE = 'fluent-read-x-video-media-resources';
export interface XVideoMediaVariant {url: string; bitrate?: number; tweetId?: string}
export type ParsedXVideoBridgeMessage = {kind: 'media'; variants: XVideoMediaVariant[]}
  | {kind: 'subtitle'; url: string; responseText: string; loadCaptions: boolean};

/** X 为单页应用，时间线/帖子切换不应丢弃同源公开媒体元数据与回放缓存。 */
export function isSameXVideoPage(left: string, right: string): boolean {
  try {
    const a = new URL(left);
    const b = new URL(right);
    return a.protocol === 'https:' && b.protocol === 'https:'
      && X_HOST_PATTERN.test(a.hostname) && X_HOST_PATTERN.test(b.hostname)
      && a.origin === b.origin;
  } catch { return false; }
}

function extractRecordTweetId(record: Record<string, unknown>, fallback?: string): string | undefined {
  if (typeof record.expanded_url === 'string') {
    const match = record.expanded_url.match(/\/status\/(\d{5,24})(?:\/|$)/);
    if (match) return match[1];
  }
  if (typeof record.source_status_id_str === 'string' && X_TWEET_ID_PATTERN.test(record.source_status_id_str)) {
    return record.source_status_id_str;
  }
  if (typeof record.rest_id === 'string' && X_TWEET_ID_PATTERN.test(record.rest_id)
    && (record.legacy !== undefined || record.__typename === 'Tweet' || record.core !== undefined)) {
    return record.rest_id;
  }
  if (typeof record.id_str === 'string' && X_TWEET_ID_PATTERN.test(record.id_str)
    && (record.extended_entities !== undefined || record.entities !== undefined || record.full_text !== undefined)) {
    return record.id_str;
  }
  return fallback;
}

/** 信任边界在浏览器 runtime；这里只验证桥接数据，并通过纯上下文端口判断页面/媒体归属。 */
export function parseXVideoBridgeMessage(input: unknown, context: {
  matchesPage: (pageHref: string) => boolean;
  mediaSource: string;
  videoCount: () => number;
}): ParsedXVideoBridgeMessage | null {
  if (!input || typeof input !== 'object') return null;
  const data = input as {source?: unknown; type?: unknown; url?: unknown; responseText?: unknown; pageHref?: unknown};
  if (data.source !== 'fluent-read') return null;
  if (typeof data.pageHref === 'string' && (data.pageHref.length > MAX_RESOURCE_URL_LENGTH || !context.matchesPage(data.pageHref))) return null;
  if (data.type === X_VIDEO_MEDIA_RESOURCES_MESSAGE) {
    if (typeof data.responseText !== 'string' || data.responseText.length > 100_000) return null;
    let values: unknown;
    try { values = JSON.parse(data.responseText); } catch { return null; }
    if (!Array.isArray(values) || values.length > 96) return null;
    const variants: XVideoMediaVariant[] = [];
    for (const value of values) {
      if (!value || typeof value !== 'object') continue;
      const variant = value as {url?: unknown; bitrate?: unknown; tweetId?: unknown};
      if (!isXVideoMediaVariantUrl(variant.url)) continue;
      const bitrate = typeof variant.bitrate === 'number' && Number.isFinite(variant.bitrate) && variant.bitrate > 0 ? variant.bitrate : undefined;
      const tweetId = typeof variant.tweetId === 'string' && X_TWEET_ID_PATTERN.test(variant.tweetId) ? variant.tweetId : undefined;
      variants.push({url: variant.url, ...(bitrate ? {bitrate} : {}), ...(tweetId ? {tweetId} : {})});
    }
    return {kind: 'media', variants};
  }
  if (data.type !== 'fluent-read-x-video-subtitle-resource' || typeof data.url !== 'string'
    || typeof data.responseText !== 'string' || data.responseText.length > MAX_SUBTITLE_SOURCE_LENGTH || !isXSubtitleResourceUrl(data.url)) return null;
  // 所有已验证的 HLS 仍交给音轨 reader 自行按 ID 选择；只有当前播放器
  // 的字幕旁路可进入原生字幕 loader，推荐视频的清单不能污染字幕时间轴。
  const mediaId = context.mediaSource.match(/(?:ext_tw_video|amplify_video|tweet_video)(?:_thumb)?\/(\d+)/)?.[1];
  const matchesMedia = mediaId ? data.url.includes(`/${mediaId}/`) : context.videoCount() <= 1;
  return {kind: 'subtitle', url: data.url, responseText: data.responseText,
    loadCaptions: matchesMedia && /WEBVTT|TYPE=SUBTITLES/i.test(data.responseText)};
}

/** 仅旁路 X 自己的时间线/详情响应，不请求 API、不读取或转发 headers 与正文。 */
export function isXVideoMetadataUrl(value: string, pageHref: string): boolean {
  try {
    const page = new URL(pageHref);
    const url = new URL(value, pageHref);
    return page.protocol === 'https:' && X_HOST_PATTERN.test(page.hostname)
      && url.protocol === 'https:' && X_HOST_PATTERN.test(url.hostname)
      && X_GRAPHQL_VIDEO_METADATA_PATH.test(url.pathname);
  } catch { return false; }
}

export function isXVideoMediaVariantUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_RESOURCE_URL_LENGTH) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'video.twimg.com' && !url.username && !url.password
      && /\/(?:ext_tw_video|amplify_video|tweet_video)\/\d+\//.test(url.pathname)
      && /\.(?:m3u8|mp4)$/i.test(url.pathname);
  } catch { return false; }
}

/** video_info 可在多种 GraphQL 包装下；只输出 URL/码率/推文 ID，不把原 JSON 带出 MAIN world。 */
export function parseXVideoMediaVariants(text: unknown): XVideoMediaVariant[] {
  if (typeof text !== 'string' || text.length > 2_000_000 || !text.includes('"video_info"')) return [];
  let root: unknown;
  try { root = JSON.parse(text); } catch { return []; }
  const pending: Array<{node: unknown; tweetId?: string}> = [{node: root}];
  const variants = new Map<string, XVideoMediaVariant>();
  let visited = 0;
  while (pending.length && visited < MAX_METADATA_DFS_VISITED && variants.size < 96) {
    const current = pending.pop()!;
    const value = current.node;
    visited += 1;
    if (!value || typeof value !== 'object') continue;
    const record = value as Record<string, unknown>;
    const tweetId = extractRecordTweetId(record, current.tweetId);
    const info = record.video_info;
    if (info && typeof info === 'object' && Array.isArray((info as {variants?: unknown}).variants)) {
      for (const variant of (info as {variants: unknown[]}).variants.slice(0, 12)) {
        if (variants.size >= 96) break;
        if (!variant || typeof variant !== 'object') continue;
        const entry = variant as {url?: unknown; content_type?: unknown; bitrate?: unknown};
        if (!isXVideoMediaVariantUrl(entry.url) || !['application/x-mpegURL', 'application/vnd.apple.mpegurl', 'video/mp4'].includes(String(entry.content_type))) continue;
        const bitrate = typeof entry.bitrate === 'number' && Number.isFinite(entry.bitrate) && entry.bitrate > 0 ? entry.bitrate : undefined;
        variants.set(entry.url, {url: entry.url, ...(bitrate ? {bitrate} : {}), ...(tweetId ? {tweetId} : {})});
      }
    }
    for (const [key, child] of Object.entries(record)) {
      if (key === 'video_info') continue;
      if (child && typeof child === 'object' && pending.length < MAX_METADATA_DFS_VISITED) pending.push({node: child, tweetId});
    }
  }
  return [...variants.values()];
}

export function isXVideoBridgeResourceUrl(url: string, pageHref: string): boolean {
  return isXSubtitleResourceUrl(url) || isXVideoMetadataUrl(url, pageHref);
}

export function createXVideoBridgeResourcePayload(url: string, responseText: unknown, pageHref: string) {
  if (!isXVideoMetadataUrl(url, pageHref)) return createXSubtitleResourcePayload(url, responseText, pageHref);
  if (pageHref.length > MAX_RESOURCE_URL_LENGTH) return null;
  const variants = parseXVideoMediaVariants(responseText);
  return variants.length ? {
    source: 'fluent-read' as const, type: X_VIDEO_MEDIA_RESOURCES_MESSAGE,
    // 不保留 GraphQL 地址的查询参数，其中可能包含用户级游标或状态。
    url: new URL(url, pageHref).origin + new URL(url, pageHref).pathname,
    responseText: JSON.stringify(variants), pageHref,
  } : null;
}

export function cleanSubtitleText(value: string): string {
  const decoded = decodeHtmlEntities(value
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, ''));
  // X 的逐词时间扩展有时经过实体转义；只移除解码后的该元数据，
  // 不把字幕里有意转义的 <vector> 等正文再按 HTML 标签剥离。
  return decoded
    .replace(/<\/?x-word-ms(?:\s[^<>]*)?\/?>/gi, '')
    .replace(/[\u200b\ufeff]/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .trim();
}

export function parseTimestamp(value: string): number | null {
  const parts = value.trim().replace(',', '.').split(':');
  if (parts.length < 2 || parts.length > 3) return null;

  const seconds = Number(parts.pop());
  const minutes = Number(parts.pop());
  const hours = parts.length === 1 ? Number(parts[0]) : 0;
  if (![hours, minutes, seconds].every(Number.isFinite)) return null;
  return (hours * 3_600 + minutes * 60 + seconds) * 1000;
}

/** 解析 X 原生字幕常见的 WebVTT sidecar；时间偏移用于 HLS 分片字幕。 */
export function parseWebVttSubtitleResponse(source: string, offsetMs = 0): VideoSubtitleCue[] {
  if (typeof source !== 'string' || source.length > MAX_SUBTITLE_SOURCE_LENGTH) return [];
  const lines = source.replace(/^\uFEFF/, '').replace(/\r/g, '').split('\n');
  const cues: VideoSubtitleCue[] = [];
  let index = 0;
  // RFC 8216 的 WebVTT cue 时间属于媒体时间轴，不能再累加 EXTINF 片段时长。
  // 存在 X-TIMESTAMP-MAP 时，只用 LOCAL→MPEGTS 映射；offsetMs 用来解开 33 位回绕。
  const mapping = source.match(/^X-TIMESTAMP-MAP\s*=([^\r\n]+)/im)?.[1];
  const local = mapping?.match(/LOCAL:([^,\s]+)/i)?.[1];
  const pts = mapping?.match(/MPEGTS:(\d+)/i)?.[1];
  const localMs = local ? parseTimestamp(local) : null;
  const wrapMs = 2 ** 33 / 90;
  const rawOffset = pts && localMs !== null ? Number(pts) / 90 - localMs : 0;
  // RFC 8216 §3.5: without X-TIMESTAMP-MAP, LOCAL 0 maps to MPEGTS 0.
  // HLS segment offsets are playlist bookkeeping and must not be added here.
  const mapOffset = mapping && pts && localMs !== null
    ? rawOffset + Math.round((offsetMs - rawOffset) / wrapMs) * wrapMs
    : 0;

  while (index < lines.length) {
    const current = lines[index].trim();
    if (!current) {
      index += 1;
      continue;
    }
    if (/^(?:NOTE(?:\s|$)|STYLE$|REGION$)/i.test(current)) {
      index += 1;
      while (index < lines.length && lines[index].trim() !== '') index += 1;
      continue;
    }

    let timing = current;
    if (!timing.includes('-->') && lines[index + 1]?.includes('-->')) {
      timing = lines[index + 1].trim();
      index += 1;
    }

    const match = timing.match(/^([^ ]+)\s+-->\s+([^ ]+)/);
    if (!match) {
      index += 1;
      continue;
    }

    const startMs = parseTimestamp(match[1]);
    const endMs = parseTimestamp(match[2]);
    if (startMs === null || endMs === null || endMs <= startMs) {
      index += 1;
      continue;
    }

    index += 1;
    const textLines: string[] = [];
    while (index < lines.length && lines[index].trim() !== '') {
      if (lines[index].includes('-->') && textLines.length === 0) break;
      textLines.push(lines[index]);
      index += 1;
    }

    const text = cleanSubtitleText(textLines.join('\n'));
    if (text) {
      cues.push({
        startMs: Math.max(0, mapOffset + startMs),
        durationMs: endMs - startMs,
        text,
      });
    }
  }

  return cues;
}

export function readAttribute(line: string, name: string): string | undefined {
  const match = line.match(new RegExp(`${name}=(?:"([^"]*)"|([^,]*))`, 'i'));
  return (match?.[1] || match?.[2] || '').trim() || undefined;
}

export function resolveResourceUrl(value: string, baseUrl: string): string | null {
  try {
    return new URL(value.trim().replace(/^"|"$/g, ''), baseUrl).toString();
  } catch {
    return null;
  }
}

export function languageCodeFromUrl(url: string): string | undefined {
  if (!/^https?:\/\/[^[]+$/i.test(url)) return undefined;
  const path = new URL(url).pathname;
  const match = path.match(/\/([A-Za-z]{2,3}(?:-[A-Za-z0-9]+)?)\.(?:m3u8|vtt|webvtt|srt)$/i);
  if (!match) return undefined;
  return match[1];
}

export function isSubtitleManifestOrSidecarUrl(value: string, pageOrigin?: string): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_RESOURCE_URL_LENGTH) return false;
  try {
    const url = new URL(value);
    if (url.username || url.password) return false;
    const allowedScheme = url.protocol === 'https:'
      || (Boolean(pageOrigin) && url.origin === pageOrigin && url.protocol === 'http:');
    return allowedScheme && /(?:\.m3u8|\.vtt|\.webvtt|\/captions\/|\/subtitles?\/)/i.test(url.pathname);
  } catch {
    return false;
  }
}

export interface HlsSubtitleManifestOptions {
  segmentStartMs?: number;
  allowUrl?: (url: string) => boolean;
  pageOrigin?: string;
}

/**
 * 通用 HLS 字幕 master/media playlist 与 WebVTT sidecar 解析器。
 * 默认允许 HTTPS 或同源 HTTP 字幕 rendition；站点桥接可传入更严格的 allowUrl（如 X 的 *.twimg.com）。
 */
export function parseHlsSubtitleManifest(
  source: string,
  baseUrl: string,
  options?: HlsSubtitleManifestOptions,
): ParsedXSubtitleResource {
  if (typeof source !== 'string' || source.length > MAX_SUBTITLE_SOURCE_LENGTH) return {cues: [], resources: []};
  try {
    const parsedBase = new URL(baseUrl);
    const allowedBase = parsedBase.protocol === 'https:'
      || (Boolean(options?.pageOrigin) && parsedBase.origin === options!.pageOrigin && parsedBase.protocol === 'http:');
    if (!allowedBase) return {cues: [], resources: []};
  } catch {
    return {cues: [], resources: []};
  }
  const trimmed = source.trim();
  if (/^WEBVTT(?:\s|$)/i.test(trimmed)) {
    return { cues: parseWebVttSubtitleResponse(trimmed, options?.segmentStartMs ?? 0), resources: [] };
  }
  // 完整 HLS 列表有 EXTM3U 头；桥接也允许单独捕获的字幕 MEDIA 标签。
  // 不能把 200 错误页或普通正文当作相对资源。
  if (!/^#EXTM3U(?:\s|$)/i.test(trimmed)
    && !/^\s*#EXT-X-MEDIA:[^\n]*TYPE=SUBTITLES/im.test(trimmed)) return {cues: [], resources: []};

  const allowUrl = options?.allowUrl ?? ((url: string) => isSubtitleManifestOrSidecarUrl(url, options?.pageOrigin));
  const resources: XSubtitleResource[] = [];
  const lines = trimmed.replace(/\r/g, '').split('\n');
  const hasSubtitleMediaTag = lines.some((line) => /#EXT-X-MEDIA:/i.test(line) && /TYPE=SUBTITLES/i.test(line));
  let pendingDurationMs = 0;
  let offsetMs = 0;

  for (const line of lines) {
    const normalized = line.trim();
    if (!normalized) continue;

    if (normalized.startsWith('#EXT-X-MEDIA:') && /TYPE=SUBTITLES/i.test(normalized)) {
      const resourceUrl = readAttribute(normalized, 'URI');
      const resolvedUrl = resourceUrl ? resolveResourceUrl(resourceUrl, baseUrl) : null;
      if (resolvedUrl && allowUrl(resolvedUrl)) {
        resources.push({
          url: resolvedUrl,
          offsetMs: 0,
          languageCode: readAttribute(normalized, 'LANGUAGE') || languageCodeFromUrl(resolvedUrl),
        });
      }
      continue;
    }

    const duration = normalized.match(/^#EXTINF:([\d.]+)/i);
    if (duration) {
      pendingDurationMs = Number(duration[1]) * 1000;
      continue;
    }

    if (normalized.startsWith('#') || hasSubtitleMediaTag) continue;
    const resolvedUrl = resolveResourceUrl(normalized, baseUrl);
    if (!resolvedUrl || !allowUrl(resolvedUrl)) continue;

    resources.push({
      url: resolvedUrl,
      offsetMs,
      languageCode: languageCodeFromUrl(resolvedUrl),
    });
    offsetMs += Number.isFinite(pendingDurationMs) ? pendingDurationMs : 0;
    pendingDurationMs = 0;
  }

  return { cues: [], resources };
}

/**
 * 解析 X 的字幕 master/media playlist。master playlist 通常通过
 * #EXT-X-MEDIA:TYPE=SUBTITLES 指向语言 playlist，media playlist 再列出
 * 带时间偏移的 WebVTT 分片。
 */
export function parseXSubtitleResource(source: string, baseUrl: string, segmentStartMs = 0): ParsedXSubtitleResource {
  return parseHlsSubtitleManifest(source, baseUrl, {segmentStartMs, allowUrl: isXSubtitleResourceUrl});
}

export function isXSubtitleResourceUrl(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_RESOURCE_URL_LENGTH) return false;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    return url.protocol === 'https:' && (host === 'video.twimg.com' || host.endsWith('.twimg.com'))
      && /(?:\.m3u8|\.vtt|\.webvtt|\/captions\/|\/subtitles?\/)/i.test(url.pathname);
  } catch {
    return false;
  }
}

/** MAIN-world 数据只用于字幕资源旁路，绝不接受无界响应或其它站点地址。 */
export function createXSubtitleResourcePayload(url: string, responseText: unknown, pageHref: string) {
  if (!isXSubtitleResourceUrl(url) || typeof pageHref !== 'string' || pageHref.length > MAX_RESOURCE_URL_LENGTH || typeof responseText !== 'string'
    || responseText.length > 1_000_000
    || !(/WEBVTT/i.test(responseText) || /^\s*#EXTM3U\b/i.test(responseText)
      || /#EXT-X-MEDIA:[^\n]*TYPE=SUBTITLES/i.test(responseText))) return null;
  return {source: 'fluent-read' as const, type: 'fluent-read-x-video-subtitle-resource', url, responseText, pageHref};
}

/** 只选择一条原生字幕语言轨道；偏好语言不存在时回退到第一条轨道。 */
export function selectXSubtitleLanguageResources<T extends {languageCode?: string}>(
  resources: readonly T[],
  preferredLanguage?: string,
): T[] {
  if (!resources.length) return [];
  const normalized = typeof preferredLanguage === 'string' ? preferredLanguage.trim().toLowerCase() : '';
  if (!normalized || normalized === 'auto') return resources.filter((resource) => resource.languageCode === resources[0].languageCode);
  const exact = resources.find((resource) => resource.languageCode?.toLowerCase() === normalized);
  const base = resources.find((resource) => resource.languageCode?.toLowerCase().split('-')[0] === normalized.split('-')[0]);
  const selectedCode = (exact || base || resources[0]).languageCode;
  return resources.filter((resource) => resource.languageCode === selectedCode);
}

const HTML_HLS_SEGMENT_CONCURRENCY = 4;
const HTML_HLS_MAX_SEGMENTS = 64;
const DEFAULT_MAX_MERGED_CUES = 4_000;

function readMediaTimeMs(video: HTMLMediaElement): number {
  return Number.isFinite(video.currentTime) && video.currentTime >= 0 ? video.currentTime * 1000 : 0;
}

/**
 * 增量合并已排序字幕与新到达分片，仅对新分片在必要时排序并通过二分查找切分进行双指针合并，
 * 避免每个 HLS/X VTT 分片到达时对整条字幕数组反复全量重排。
 */
export function mergeSubtitleCuesIncremental(
  existing: readonly VideoSubtitleCue[],
  incoming: readonly VideoSubtitleCue[],
  maxCount = DEFAULT_MAX_MERGED_CUES,
): VideoSubtitleCue[] {
  if (maxCount <= 0) return [];
  const validIncoming: VideoSubtitleCue[] = [];
  let prevStart = -Infinity;
  let incomingSorted = true;
  for (let i = 0; i < incoming.length; i += 1) {
    const cue = incoming[i]!;
    if (
      !Number.isFinite(cue.startMs)
      || cue.startMs < 0
      || !Number.isFinite(cue.durationMs)
      || cue.durationMs <= 0
      || !cue.text.trim()
    ) {
      continue;
    }
    if (cue.startMs < prevStart) incomingSorted = false;
    prevStart = cue.startMs;
    validIncoming.push(cue);
  }
  if (validIncoming.length === 0) return existing.length <= maxCount ? existing.slice() : existing.slice(0, maxCount);
  if (!incomingSorted) validIncoming.sort((left, right) => left.startMs - right.startMs);

  const isSameCue = (left: VideoSubtitleCue, right: VideoSubtitleCue): boolean =>
    left.startMs === right.startMs && left.durationMs === right.durationMs && left.text === right.text;

  const pushUnique = (target: VideoSubtitleCue[], cue: VideoSubtitleCue): void => {
    for (let i = target.length - 1; i >= 0 && target[i]!.startMs === cue.startMs; i -= 1) {
      if (isSameCue(target[i]!, cue)) return;
    }
    target.push(cue);
  };

  if (existing.length === 0) {
    const merged: VideoSubtitleCue[] = [];
    for (let i = 0; i < validIncoming.length && merged.length < maxCount; i += 1) {
      pushUnique(merged, validIncoming[i]!);
    }
    return merged;
  }

  const firstIncomingStart = validIncoming[0]!.startMs;
  let low = 0;
  let high = existing.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (existing[mid]!.startMs < firstIncomingStart) low = mid + 1;
    else high = mid;
  }

  const split = Math.min(low, maxCount);
  const merged: VideoSubtitleCue[] = existing.slice(0, split);
  let i = split;
  let j = 0;
  while (merged.length < maxCount && (i < existing.length || j < validIncoming.length)) {
    const left = existing[i];
    const right = validIncoming[j];
    if (!right || (left && left.startMs <= right.startMs)) {
      pushUnique(merged, left!);
      i += 1;
    } else {
      pushUnique(merged, right);
      j += 1;
    }
  }
  return merged;
}

export interface HtmlHlsSubtitleDiscovererOptions {
  pageOrigin: () => string;
  fetchText: (url: string, options: {signal: AbortSignal; credentials: RequestCredentials; maxBytes: number}) => Promise<string>;
  isActive: () => boolean;
  onCues: (url: string, cues: VideoSubtitleCue[]) => void;
  getCurrentTimeMs?: () => number;
  concurrency?: number;
}

/** 在非 X 的 HTML 媒体页预先发现 HLS master/media/WebVTT 原生字幕轨，并发按播放位置优先拉取分片。 */
export function createHtmlHlsSubtitleDiscoverer(options: HtmlHlsSubtitleDiscovererOptions) {
  let lastKey = '';
  let abort: AbortController | undefined;
  const maxConcurrency = Math.max(1, Math.floor(options.concurrency ?? HTML_HLS_SEGMENT_CONCURRENCY));
  return {
    reset(): void {
      abort?.abort();
      abort = undefined;
      lastKey = '';
    },
    sync(video: HTMLMediaElement | null, language: string): void {
      if (!video || !options.isActive()) return;
      const mediaUrl = video.currentSrc || video.src || video.querySelector<HTMLSourceElement>('source[src]')?.src || '';
      const origin = options.pageOrigin();
      if (!mediaUrl || !isSubtitleManifestOrSidecarUrl(mediaUrl, origin) || !/\.m3u8(?:[?#]|$)/i.test(mediaUrl)) return;
      const key = `${mediaUrl}|${language}`;
      if (lastKey === key) return;
      abort?.abort();
      lastKey = key;
      const controller = new AbortController();
      abort = controller;
      const creds = (url: string): RequestCredentials => new URL(url).origin === origin ? 'include' : 'omit';
      const stillCurrent = () => options.isActive() && !controller.signal.aborted && abort === controller;
      const readPlaybackMs = (): number => {
        const provided = options.getCurrentTimeMs?.();
        return typeof provided === 'number' && Number.isFinite(provided) && provided >= 0
          ? provided
          : readMediaTimeMs(video);
      };
      void (async () => {
        try {
          const masterText = await options.fetchText(mediaUrl, {signal: controller.signal, credentials: creds(mediaUrl), maxBytes: 1_000_000});
          if (!stillCurrent()) return;
          const master = parseHlsSubtitleManifest(masterText, mediaUrl, {pageOrigin: origin});
          if (master.cues.length > 0) {
            options.onCues(mediaUrl, master.cues);
            return;
          }
          const languages = master.resources.filter((resource) => resource.languageCode);
          const selected = languages.length > 0 ? selectXSubtitleLanguageResources(languages, language) : master.resources;
          for (const rendition of selected.slice(0, 1)) {
            const text = await options.fetchText(rendition.url, {signal: controller.signal, credentials: creds(rendition.url), maxBytes: 1_000_000});
            if (!stillCurrent()) return;
            const parsed = parseHlsSubtitleManifest(text, rendition.url, {segmentStartMs: rendition.offsetMs, pageOrigin: origin});
            if (parsed.cues.length > 0) {
              options.onCues(rendition.url, parsed.cues);
              continue;
            }
            const initialMs = readPlaybackMs();
            const pending = parsed.resources.length > HTML_HLS_MAX_SEGMENTS
              ? [...parsed.resources]
                .sort((left, right) => Math.abs(left.offsetMs - initialMs) - Math.abs(right.offsetMs - initialMs))
                .slice(0, HTML_HLS_MAX_SEGMENTS)
              : parsed.resources.slice();
            const takeNearestSegment = (): XSubtitleResource | undefined => {
              if (pending.length === 0) return undefined;
              const targetMs = readPlaybackMs();
              let bestIndex = 0;
              let bestDistance = Math.abs(pending[0]!.offsetMs - targetMs);
              for (let i = 1; i < pending.length; i += 1) {
                const distance = Math.abs(pending[i]!.offsetMs - targetMs);
                if (distance < bestDistance) {
                  bestDistance = distance;
                  bestIndex = i;
                }
              }
              return pending.splice(bestIndex, 1)[0];
            };
            const workerCount = Math.min(maxConcurrency, pending.length);
            const workers = Array.from({length: workerCount}, async () => {
              while (stillCurrent()) {
                const segment = takeNearestSegment();
                if (!segment) return;
                const segmentText = await options.fetchText(segment.url, {signal: controller.signal, credentials: creds(segment.url), maxBytes: 1_000_000});
                if (!stillCurrent()) return;
                const segmentParsed = parseHlsSubtitleManifest(segmentText, segment.url, {segmentStartMs: segment.offsetMs, pageOrigin: origin});
                if (segmentParsed.cues.length > 0) options.onCues(segment.url, segmentParsed.cues);
              }
            });
            try {
              await Promise.all(workers);
            } catch (error) {
              controller.abort(error);
              throw error;
            }
          }
        } catch {
          // 跨域受限、清单不含字幕轨或网络失败时静默回退到原生 TextTrack 或本地识别。
        } finally {
          if (abort === controller) abort = undefined;
        }
      })();
    },
  };
}
