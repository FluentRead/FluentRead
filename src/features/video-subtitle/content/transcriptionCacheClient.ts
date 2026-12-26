/**
 * @file src/features/video-subtitle/content/transcriptionCacheClient.ts
 * 文件职责：从当前 X 或 HTML 媒体提取可跨刷新复用的身份，并通过后台消息读写完整识别字幕。
 * 主要内容：使用视频所属帖子的链接、媒体缩略图和稳定源定位缓存；比较逐步补全的媒体身份，校验返回 cue，容忍存储暂时不可用。
 * 模块边界：内容页只传递文本和媒体身份，不直接打开数据库、不保存音频、不决定播放器会话的恢复时机。
 */
import {sha256Hex} from '@/src/shared/function/sha256';
import type {VideoSubtitleCue} from './youtubeSubtitleData';
import {
  buildVideoAiSubtitleCacheIdentity,
  buildVideoAiSubtitleVideoKey,
  normalizeCacheMediaUrl,
  normalizeCompletedVideoAiSubtitleCues,
  type VideoAiSubtitleCacheRequest,
  type VideoAiSubtitleCacheSource,
} from '../transcriptionCache';

/** 元数据补全或暂时缺失不代表换视频；两边都有媒体 ID 时优先拒绝真正的媒体冲突。 */
export function isSameVideoTranscriptionMedia(previous: VideoAiSubtitleCacheSource, next: VideoAiSubtitleCacheSource): boolean {
  const previousKey = buildVideoAiSubtitleVideoKey(previous);
  const nextKey = buildVideoAiSubtitleVideoKey(next);
  if (previousKey && previousKey === nextKey) return true;
  if (previousKey?.startsWith('media:') && nextKey?.startsWith('media:')) return false;
  const previousPoster = buildVideoAiSubtitleVideoKey({poster: previous.poster});
  const nextPoster = buildVideoAiSubtitleVideoKey({poster: next.poster});
  if (previousPoster && nextPoster) return previousPoster === nextPoster;
  const previousDirect = buildVideoAiSubtitleVideoKey({directSource: previous.directSource});
  const nextDirect = buildVideoAiSubtitleVideoKey({directSource: next.directSource});
  if (previousDirect && nextDirect) return previousDirect === nextDirect;
  const postKey = (source: VideoAiSubtitleCacheSource) => buildVideoAiSubtitleVideoKey({
    tweetId: source.tweetId, statusUrl: source.statusUrl, tweetUrl: source.tweetUrl, videoIndex: source.videoIndex,
  });
  const previousPost = postKey(previous);
  return Boolean(previousPost && previousPost === postKey(next));
}

/** 同一媒体丢失临时属性时保留最后确认的信息；切换媒体时直接使用新身份。 */
export function mergeVideoTranscriptionMediaIdentity(
  previous: VideoAiSubtitleCacheSource | null, next: VideoAiSubtitleCacheSource | null, sameMedia: boolean,
): VideoAiSubtitleCacheSource | null {
  return sameMedia && previous && next ? {...next,
    poster: next.poster || previous.poster, directSource: next.directSource || previous.directSource,
  } : next;
}

/** 将 DOM/source 变化与媒体变化分开判断，运行时据此决定保留还是取消识别会话。 */
export function getVideoTranscriptionMediaTransition(
  previous: VideoAiSubtitleCacheSource | null, next: VideoAiSubtitleCacheSource | null,
  sameVideo: boolean, previousSource: string, nextSource: string,
  previousConnected = false,
  disownedFallbackKey = '',
): {sameMedia: boolean; identity: VideoAiSubtitleCacheSource | null; key: string} {
  const previousKey = previous ? buildVideoAiSubtitleVideoKey(previous) || previousSource : '';
  const rawNextKey = next ? buildVideoAiSubtitleVideoKey(next) || nextSource : '';
  const sanitizedNext = disownedFallbackKey && next && rawNextKey === disownedFallbackKey
    ? {poster: next.poster, directSource: next.directSource}
    : next;
  const nextKey = sanitizedNext ? buildVideoAiSubtitleVideoKey(sanitizedNext) || nextSource : '';
  // 复用同一个 <video> 切换不同 src 时，不能仅靠页面/推文回退键把新视频误判为同一媒体并继承旧 poster。
  const sourceReplaced = Boolean(sameVideo && previousSource && nextSource && previousSource !== nextSource);
  const confirmedSameKey = Boolean(previousKey && nextKey && previousKey === nextKey && !previousKey.startsWith('tweet:'));
  const enriched = sameVideo && previousSource === nextSource && (!previousKey || previousKey.startsWith('blob:'));
  // 两个同时挂载在 DOM 中的不同 <video> 元素永远是独立媒体（如 X 信息流/沉浸视频流多视频共存）。
  const sameMedia = Boolean(sanitizedNext && (!previousConnected || sameVideo) && (
    sourceReplaced ? confirmedSameKey : (enriched || (previous && isSameVideoTranscriptionMedia(previous, sanitizedNext)))
  ));
  // 已确认换媒体时，若新视频尚无独立媒体 ID 且回退到与旧视频相同的推文键（如 URL 尚未切换的沉浸流），
  // 丢弃冲突的推文回退键，避免误恢复或覆盖旧视频的本地 AI 字幕缓存。
  const previousPostKey = !sameMedia && sanitizedNext && nextKey.startsWith('tweet:') && previous
    ? buildVideoAiSubtitleVideoKey({
      tweetId: previous.tweetId, statusUrl: previous.statusUrl, tweetUrl: previous.tweetUrl, videoIndex: previous.videoIndex,
    })
    : null;
  const nextIdentity = previousPostKey && previousPostKey === nextKey
    ? {poster: sanitizedNext!.poster, directSource: sanitizedNext!.directSource}
    : sanitizedNext;
  const identity = mergeVideoTranscriptionMediaIdentity(previous, nextIdentity, sameMedia);
  return {sameMedia, identity, key: identity ? buildVideoAiSubtitleVideoKey(identity) || nextSource : ''};
}

const streamIds = new WeakMap<object, string>();
const htmlIdentities = new WeakMap<HTMLMediaElement, {source: string; mediaId: string}>();
let streamSequence = 0;

export function getVideoTranscriptionCacheRequest(
  video: HTMLMediaElement | null, model: unknown, language: string, href: string, confirmedIdentity?: VideoAiSubtitleCacheSource | null,
): VideoAiSubtitleCacheRequest | null {
  if (!video) return null;
  if (confirmedIdentity) return {source: confirmedIdentity, model, videoSourceLanguage: language};
  const page = new URL(href);
  if (!/(^|\.)(x|twitter)\.com$/i.test(page.hostname)) {
    const stream = video.srcObject;
    if (stream) {
      if (!streamIds.has(stream)) streamIds.set(stream, `stream:${++streamSequence}`);
      return {source: {mediaId: streamIds.get(stream)!}, model, videoSourceLanguage: language};
    }
    const rawSource = video.currentSrc || video.src || video.querySelector<HTMLSourceElement>('source[src]')?.src;
    if (!rawSource) return null;
    const trimmedSource = rawSource.trim();
    if (/^(?:blob|data):/iu.test(trimmedSource)) {
      return {source: {directSource: trimmedSource}, model, videoSourceLanguage: language};
    }
    const normalizedSource = normalizeCacheMediaUrl(trimmedSource);
    if (!normalizedSource) return null;
    // 归一化后的地址只参与摘要，去除易变签名/过期参数并保留业务媒体 ID。
    let identity = htmlIdentities.get(video);
    if (!identity || identity.source !== normalizedSource) {
      identity = {source: normalizedSource, mediaId: `html:${sha256Hex(normalizedSource)}`};
      htmlIdentities.set(video, identity);
    }
    return {source: {mediaId: identity.mediaId}, model, videoSourceLanguage: language};
  }
  const post = video.closest('article');
  const findStatusPermalink = (root: ParentNode | null | undefined): HTMLAnchorElement | undefined =>
    Array.from(root?.querySelectorAll<HTMLAnchorElement>('a[href]') || [])
      .find(link => /\/status\/\d+(?:\/|$)/.test(link.pathname || link.getAttribute('href')!));
  let localPermalink: HTMLAnchorElement | undefined;
  let poster = (video as HTMLVideoElement).poster;
  // X 首页有时把缩略图放在 video 的兄弟 img 或内联背景图，引用推文也自带 status 链接；
  // 仅在当前唯一视频的局部容器内查找，避免跨到同帖另一视频。
  let scope = video.parentElement;
  for (let depth = 0; scope && depth < 6; depth += 1, scope = scope.parentElement) {
    const scopedVideos = scope.querySelectorAll('video');
    if (scopedVideos.length !== 1 || scopedVideos[0] !== video) break;
    if (!localPermalink) localPermalink = findStatusPermalink(scope);
    if (!poster) {
      const image = Array.from(scope.querySelectorAll<HTMLImageElement>('img[src]'))
        .find(candidate => /^https:\/\/pbs\.twimg\.com\/(?:ext_tw_video|amplify_video|tweet_video)_thumb\/\d+\//iu.test(candidate.src));
      poster = image?.src || '';
    }
    if (!poster) {
      for (const node of scope.querySelectorAll<HTMLElement>('[style*="background"]')) {
        const match = node.getAttribute('style')!.match(/https:\/\/pbs\.twimg\.com\/(?:ext_tw_video|amplify_video|tweet_video)_thumb\/\d+\/[^"')\s]+/iu);
        if (match) { poster = match[0]; break; }
      }
    }
    if (scope === post) break;
  }
  const permalink = localPermalink || findStatusPermalink(post);
  const statusUrl = permalink?.href || href;
  const explicitIndex = statusUrl.match(/\/status\/\d+\/video\/(\d+)(?:[/?#]|$)/)?.[1];
  const videos = Array.from(post?.querySelectorAll<HTMLMediaElement>('video') || []);
  const index = videos.indexOf(video);
  const videoIndex = (localPermalink || index <= 0)
    ? (explicitIndex || (index >= 0 ? String(index + 1) : ''))
    : String(index + 1);
  return {source: {
    statusUrl,
    ...(videoIndex ? {videoIndex} : {}),
    poster,
    directSource: video.currentSrc || video.src,
  }, model, videoSourceLanguage: language};
}

export function extractXMediaIdFromText(value: string): string {
  return value.match(/(?:ext_tw_video|amplify_video|tweet_video)(?:_thumb)?\/(\d+)/)?.[1] || '';
}

export function getVideoTranscriptionPostKey(source: VideoAiSubtitleCacheSource | null): string | null {
  return source ? buildVideoAiSubtitleVideoKey({
    tweetId: source.tweetId, statusUrl: source.statusUrl, tweetUrl: source.tweetUrl, videoIndex: source.videoIndex,
  }) : null;
}

/** 跟踪当前视频的切换代际、冲突推文回退键、旧媒体 ID 与 AI 识别会话归属，拦截切视频后的迟到结果与桥接回放串台。 */
export class VideoMediaSwitchGuard {
  private mediaEpoch = 0;
  private aiEpoch = -1;
  private aiVideo: HTMLMediaElement | null = null;
  private switched = false;
  private replaying = false;
  private disownedPostKey = '';
  private readonly previousMediaIds = new Set<string>();

  get epoch(): number { return this.mediaEpoch; }
  get disownedFallbackKey(): string { return this.disownedPostKey; }
  get isReplaying(): boolean { return this.replaying; }

  runBridgeReplay(dispatch: () => void): void {
    this.replaying = true;
    try { dispatch(); } finally { this.replaying = false; }
  }

  noteSameMediaIdentityChange(): void { this.disownedPostKey = ''; }

  noteMediaChange(
    previousIdentity: VideoAiSubtitleCacheSource | null,
    nextIdentity: VideoAiSubtitleCacheSource | null,
    previousSource: string,
    hadPreviousVideo: boolean,
  ): void {
    this.mediaEpoch += 1;
    const previousPostKey = getVideoTranscriptionPostKey(previousIdentity);
    this.disownedPostKey = previousPostKey && previousPostKey === getVideoTranscriptionPostKey(nextIdentity) ? previousPostKey : '';
    if (!hadPreviousVideo) return;
    this.switched = true;
    const candidates = [
      extractXMediaIdFromText(previousSource),
      extractXMediaIdFromText(typeof previousIdentity?.poster === 'string' ? previousIdentity.poster : ''),
      extractXMediaIdFromText(typeof previousIdentity?.directSource === 'string' ? previousIdentity.directSource : ''),
      typeof previousIdentity?.mediaId === 'string' ? previousIdentity.mediaId.replace(/^media:/, '') : '',
    ];
    for (const id of candidates) {
      if (!id) continue;
      this.previousMediaIds.add(id);
      if (this.previousMediaIds.size > 256) this.previousMediaIds.delete(this.previousMediaIds.keys().next().value!);
    }
  }

  shouldBlockSidecarCaption(mediaSource: string, resourceUrl: string, hasObservedVideo: boolean): boolean {
    if (extractXMediaIdFromText(mediaSource)) return false;
    if (!hasObservedVideo || (this.replaying && this.switched)) return true;
    const resourceMediaId = extractXMediaIdFromText(resourceUrl);
    return Boolean(resourceMediaId && this.previousMediaIds.has(resourceMediaId));
  }

  bindAiSession(video: HTMLMediaElement | null): void {
    this.aiEpoch = this.mediaEpoch;
    this.aiVideo = video;
  }

  clearAiSession(): void {
    this.aiEpoch = -1;
    this.aiVideo = null;
  }

  isCurrentAiMedia(video: HTMLMediaElement | null): boolean {
    return this.aiEpoch === this.mediaEpoch && this.aiVideo !== null && this.aiVideo === video;
  }

  reset(): void {
    this.previousMediaIds.clear();
    this.disownedPostKey = '';
    this.switched = false;
    this.replaying = false;
    this.clearAiSession();
  }
}

const VIDEO_AI_CACHE_GET_TIMEOUT_MS = 5_000;

export class VideoTranscriptionCacheClient {
  private readonly pendingCancels = new Set<() => void>();
  constructor(private readonly send: (message: unknown) => Promise<unknown>) {}
  dispose(): void {
    for (const cancel of [...this.pendingCancels]) cancel();
    this.pendingCancels.clear();
  }
  async get(request: VideoAiSubtitleCacheRequest): Promise<VideoSubtitleCue[] | null> {
    if (!buildVideoAiSubtitleCacheIdentity(request)) return null;
    let timer!: ReturnType<typeof setTimeout>;
    let cancel!: () => void;
    const timeout = new Promise<undefined>(resolve => {
      cancel = () => {
        clearTimeout(timer);
        resolve(undefined);
      };
      timer = setTimeout(cancel, VIDEO_AI_CACHE_GET_TIMEOUT_MS);
      this.pendingCancels.add(cancel);
    });
    try {
      const pending = this.send({type: 'fluentReadGetVideoAiSubtitleCache', ...request});
      void pending.catch(() => undefined);
      const result = await Promise.race([
        pending,
        timeout,
      ]) as {success?: boolean; hit?: boolean; cues?: VideoSubtitleCue[]} | undefined;
      if (!result?.success || !result.hit || !Array.isArray(result.cues)) return null;
      const cues = normalizeCompletedVideoAiSubtitleCues(result.cues);
      return cues.length ? cues : null;
    } catch { return null; }
    finally {
      clearTimeout(timer);
      this.pendingCancels.delete(cancel);
    }
  }
  async set(request: VideoAiSubtitleCacheRequest, cues: readonly VideoSubtitleCue[]): Promise<void> {
    if (!buildVideoAiSubtitleCacheIdentity(request)) return;
    try { await this.send({type: 'fluentReadSetVideoAiSubtitleCache', ...request, cues}); }
    catch { /* 缓存失败不影响本次已完成字幕。 */ }
  }
}
