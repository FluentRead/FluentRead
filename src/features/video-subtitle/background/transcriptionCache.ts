/**
 * @file src/features/video-subtitle/background/transcriptionCache.ts
 * 文件职责：在后台私有 IndexedDB 中持久化 X 视频完整本地 AI 字幕结果。
 * 主要内容：规范化稳定视频身份、模型/语言/schema 缓存键，限制完整 cue、TTL 与 LRU，并提供 get/set/stats/clear。
 * 模块边界：只保存已完成字幕 cue 和身份元数据，不保存音频、partial/error 状态，也不访问网页播放器或配置凭据。
 */
import Dexie, {type Table} from 'dexie';
import type {VideoSubtitleCue} from '@/src/features/video-subtitle/content/youtubeSubtitleData';
import {
  buildVideoAiSubtitleCacheIdentity,
  buildVideoAiSubtitleCacheKey,
  normalizeCompletedVideoAiSubtitleCues,
  type VideoAiSubtitleCacheGetOptions,
  type VideoAiSubtitleCacheIdentity,
  type VideoAiSubtitleCacheRequest,
  type VideoAiSubtitleCacheSetOptions,
} from '@/src/features/video-subtitle/transcriptionCache';

export const VIDEO_AI_SUBTITLE_CACHE_DATABASE_NAME = 'FluentReadVideoAiSubtitleCache' as const;
export const VIDEO_AI_SUBTITLE_CACHE_DATABASE_VERSION = 2 as const;
export const VIDEO_AI_SUBTITLE_CACHE_MAX_ENTRIES = 256 as const;
export const VIDEO_AI_SUBTITLE_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

interface StoredVideoAiSubtitleCache extends VideoAiSubtitleCacheIdentity {
  key: string;
  cues: VideoSubtitleCue[];
  partial?: boolean;
  createdAt: number;
  updatedAt: number;
  lastAccessedAt: number;
  expiresAt: number;
  bytes: number;
}

export interface VideoAiSubtitleCacheStats {
  entries: number;
  bytes: number;
  maxEntries: number;
  ttlMs: number;
}

export class FluentReadVideoAiSubtitleCacheDatabase extends Dexie {
  entries!: Table<StoredVideoAiSubtitleCache, string>;

  constructor(name: string = VIDEO_AI_SUBTITLE_CACHE_DATABASE_NAME) {
    super(name);
    this.version(1).stores({
      entries: '&key, videoKey, lastAccessedAt, expiresAt',
    });
    this.version(VIDEO_AI_SUBTITLE_CACHE_DATABASE_VERSION).stores({
      entries: '&key, videoKey, lastAccessedAt, updatedAt, expiresAt',
    });
  }
}

function serializedBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

function rankReusableEntry(
  requested: VideoAiSubtitleCacheIdentity,
  entry: StoredVideoAiSubtitleCache,
  now: number,
  includePartial: boolean,
): number {
  if (entry.expiresAt <= now) return -1;
  if (entry.videoKey !== requested.videoKey || entry.schemaFingerprint !== requested.schemaFingerprint) return -1;
  if (entry.provider !== requested.provider || entry.nativeBaseUrl !== requested.nativeBaseUrl) return -1;
  if (entry.partial && !includePartial) return -1;
  const sameModel = entry.model === requested.model;
  const higherModel = requested.provider !== 'native-qwen'
    && (requested.model === 'tiny' || requested.model === 'base')
    && entry.model === 'small';
  if (!sameModel && !higherModel) return -1;
  const sameLanguage = entry.sourceLanguage === requested.sourceLanguage;
  const explicitFallback = requested.sourceLanguage === 'auto' && entry.sourceLanguage !== 'auto';
  if (!sameLanguage && !explicitFallback) return -1;
  return (entry.partial ? 0 : 8) + (sameModel ? 4 : 0) + (sameLanguage ? 2 : 0);
}

export class VideoAiSubtitleCacheRepository {
  constructor(readonly database: FluentReadVideoAiSubtitleCacheDatabase = new FluentReadVideoAiSubtitleCacheDatabase()) {}

  private async pruneExpired(now: number): Promise<void> {
    await this.database.entries.where('expiresAt').belowOrEqual(now).delete();
  }

  private async pruneLru(): Promise<void> {
    const keys = await this.database.entries.orderBy('updatedAt').primaryKeys();
    const excess = keys.length - VIDEO_AI_SUBTITLE_CACHE_MAX_ENTRIES;
    if (excess > 0) await this.database.entries.bulkDelete(keys.slice(0, excess));
  }

  async get(
    request: VideoAiSubtitleCacheRequest,
    now = Date.now(),
    options?: VideoAiSubtitleCacheGetOptions,
  ): Promise<VideoSubtitleCue[] | null> {
    const identity = buildVideoAiSubtitleCacheIdentity(request);
    if (!identity) return null;
    const key = buildVideoAiSubtitleCacheKey(identity);
    const includePartial = options?.includePartial === true;
    return this.database.transaction('r', this.database.entries, async () => {
      const exact = await this.database.entries.get(key);
      if (exact && exact.expiresAt > now && !exact.partial) {
        return structuredClone(exact.cues);
      }
      const candidates = await this.database.entries.where('videoKey').equals(identity.videoKey).toArray();
      let best: StoredVideoAiSubtitleCache | null = null;
      let bestRank = -1;
      for (const candidate of candidates) {
        const rank = rankReusableEntry(identity, candidate, now, includePartial);
        if (rank < 0) continue;
        if (rank > bestRank || (rank === bestRank && candidate.updatedAt > best!.updatedAt)) {
          best = candidate;
          bestRank = rank;
        }
      }
      return best ? structuredClone(best.cues) : null;
    });
  }

  async set(
    request: VideoAiSubtitleCacheRequest,
    cues: unknown,
    now = Date.now(),
    options?: VideoAiSubtitleCacheSetOptions,
  ): Promise<boolean> {
    const identity = buildVideoAiSubtitleCacheIdentity(request);
    const normalizedCues = normalizeCompletedVideoAiSubtitleCues(cues);
    if (!identity || normalizedCues.length === 0) return false;
    const key = buildVideoAiSubtitleCacheKey(identity);
    const isPartial = options?.partial === true;
    return this.database.transaction('rw', this.database.entries, async () => {
      await this.pruneExpired(now);
      const existing = await this.database.entries.get(key);
      if (isPartial && existing && !existing.partial && existing.expiresAt > now) {
        return false;
      }
      await this.database.entries.put({
        ...identity,
        key,
        cues: normalizedCues,
        ...(isPartial ? {partial: true} : {}),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        lastAccessedAt: now,
        expiresAt: now + VIDEO_AI_SUBTITLE_CACHE_TTL_MS,
        bytes: serializedBytes(normalizedCues),
      });
      await this.pruneLru();
      return true;
    });
  }

  async checkpoint(request: VideoAiSubtitleCacheRequest, cues: unknown, now = Date.now()): Promise<boolean> {
    return this.set(request, cues, now, {partial: true});
  }

  async stats(now = Date.now()): Promise<VideoAiSubtitleCacheStats> {
    return this.database.transaction('rw', this.database.entries, async () => {
      await this.pruneExpired(now);
      const entries = await this.database.entries.toArray();
      return {
        entries: entries.length,
        bytes: entries.reduce((total, entry) => total + entry.bytes, 0),
        maxEntries: VIDEO_AI_SUBTITLE_CACHE_MAX_ENTRIES,
        ttlMs: VIDEO_AI_SUBTITLE_CACHE_TTL_MS,
      };
    });
  }

  async clear(): Promise<void> {
    await this.database.entries.clear();
  }
}

export const videoAiSubtitleCacheRepository = new VideoAiSubtitleCacheRepository();
