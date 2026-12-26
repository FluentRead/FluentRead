/**
 * @file src/platform/tts/persistentAudioCache.ts
 * 文件职责：为后台 TTS 音频缓存提供基于 CacheStorage 的持久化 L2 存储，跨 MV3 Service Worker 重启保留已合成音频。
 * 主要内容：实现 createBrowserTtsAudioStore，使用 SHA-256 安全虚拟 URL 与 URI 编码元数据头校验原始键防止哈希碰撞，按 TTL、条数与总字节上限淘汰最旧条目，并在无 caches 或配额异常时静默降级为无操作。
 * 模块边界：本文件属于 platform/tts 适配层，只封装 CacheStorage 持久化细节，不参与内存 LRU 或合成策略编排。
 */

import type {TtsCachedAudioPayload, TtsPersistentAudioStore} from '@/src/core/tts/audioCache';
import type {TtsSourceId} from '@/src/core/tts/backoff';
import type {SpeechCue} from '@/src/core/tts/speechProgress';
import {sha256Hex} from '@/src/shared/function/sha256';

export interface PersistentTtsAudioStoreOptions {
    readonly cacheName?: string;
    readonly maxEntries?: number;
    readonly maxBytes?: number;
    readonly maxEntryBytes?: number;
    readonly ttlMs?: number;
    readonly now?: () => number;
    readonly caches?: CacheStorage;
}

interface StoredAudioMeta {
    readonly key: string;
    readonly voice: string;
    readonly source?: TtsSourceId;
    readonly timings?: SpeechCue[];
    readonly bytes: number;
    readonly createdAt: number;
    readonly expiresAt: number;
}

export const DEFAULT_TTS_PERSISTENT_CACHE_NAME = 'fluentread-tts-audio-v1';
export const DEFAULT_TTS_PERSISTENT_CACHE_LIMITS = Object.freeze({
    maxEntries: 256,
    maxBytes: 24 * 1024 * 1024,
    maxEntryBytes: 2 * 1024 * 1024,
    ttlMs: 7 * 24 * 60 * 60 * 1000,
});

const CACHE_URL_PREFIX = 'https://fluentread-tts-cache.local/v1/';
const META_HEADER = 'X-FluentRead-Tts-Meta';

function buildCacheUrl(key: string): string {
    return `${CACHE_URL_PREFIX}${sha256Hex(key)}`;
}

function encodeMeta(meta: StoredAudioMeta): string {
    return encodeURIComponent(JSON.stringify(meta));
}

function parseMeta(raw: string | null): StoredAudioMeta | null {
    if (!raw) return null;
    try {
        const parsed = JSON.parse(decodeURIComponent(raw)) as Partial<StoredAudioMeta> | null;
        if (
            !parsed
            || typeof parsed.key !== 'string'
            || typeof parsed.voice !== 'string'
            || typeof parsed.bytes !== 'number'
            || !Number.isFinite(parsed.bytes)
            || typeof parsed.createdAt !== 'number'
            || !Number.isFinite(parsed.createdAt)
            || typeof parsed.expiresAt !== 'number'
            || !Number.isFinite(parsed.expiresAt)
        ) {
            return null;
        }
        return parsed as StoredAudioMeta;
    } catch {
        return null;
    }
}

/** 创建基于浏览器 CacheStorage 的有界持久化 TTS 音频存储。 */
export function createBrowserTtsAudioStore(
    options: PersistentTtsAudioStoreOptions = {},
): TtsPersistentAudioStore {
    const cacheName = options.cacheName ?? DEFAULT_TTS_PERSISTENT_CACHE_NAME;
    const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_TTS_PERSISTENT_CACHE_LIMITS.maxEntries);
    const maxBytes = Math.max(1, options.maxBytes ?? DEFAULT_TTS_PERSISTENT_CACHE_LIMITS.maxBytes);
    const maxEntryBytes = Math.max(1, Math.min(maxBytes, options.maxEntryBytes ?? DEFAULT_TTS_PERSISTENT_CACHE_LIMITS.maxEntryBytes));
    const defaultTtlMs = Math.max(1, options.ttlMs ?? DEFAULT_TTS_PERSISTENT_CACHE_LIMITS.ttlMs);
    const now = options.now ?? (() => Date.now());

    const getCacheStorage = (): CacheStorage | undefined =>
        options.caches ?? (typeof caches !== 'undefined' ? caches : undefined);

    const openCache = async (): Promise<Cache | null> => {
        const storage = getCacheStorage();
        if (!storage) return null;
        try {
            return await storage.open(cacheName);
        } catch {
            return null;
        }
    };

    const pruneOverflow = async (cache: Cache, current: number): Promise<void> => {
        const requests = await cache.keys();
        const valid: Array<{request: Request; meta: StoredAudioMeta}> = [];
        let totalBytes = 0;

        for (const request of requests) {
            const response = await cache.match(request);
            if (!response) continue;
            const meta = parseMeta(response.headers.get(META_HEADER));
            if (!meta || current >= meta.expiresAt) {
                await cache.delete(request);
                continue;
            }
            valid.push({request, meta});
            totalBytes += meta.bytes;
        }

        if (valid.length <= maxEntries && totalBytes <= maxBytes) return;
        valid.sort((a, b) => a.meta.createdAt - b.meta.createdAt);
        let remainingEntries = valid.length;
        for (const entry of valid) {
            if (remainingEntries <= maxEntries && totalBytes <= maxBytes) break;
            await cache.delete(entry.request);
            remainingEntries -= 1;
            totalBytes = Math.max(0, totalBytes - entry.meta.bytes);
        }
    };

    return {
        async get(key: string): Promise<TtsCachedAudioPayload | undefined> {
            const cache = await openCache();
            if (!cache) return undefined;
            const url = buildCacheUrl(key);
            try {
                const response = await cache.match(url);
                if (!response) return undefined;
                const meta = parseMeta(response.headers.get(META_HEADER));
                if (!meta || meta.key !== key || now() >= meta.expiresAt) {
                    await cache.delete(url);
                    return undefined;
                }
                const audio = await response.arrayBuffer();
                if (audio.byteLength === 0) {
                    await cache.delete(url);
                    return undefined;
                }
                return {
                    audio,
                    contentType: response.headers.get('Content-Type') || 'audio/mpeg',
                    voice: meta.voice,
                    ...(meta.source === undefined ? {} : {source: meta.source}),
                    ...(meta.timings === undefined ? {} : {timings: meta.timings}),
                };
            } catch {
                return undefined;
            }
        },

        async set(key: string, payload: TtsCachedAudioPayload, ttlMs = defaultTtlMs): Promise<void> {
            const bytes = payload.audio.byteLength;
            if (bytes <= 0 || bytes > maxEntryBytes) return;
            const cache = await openCache();
            if (!cache) return;
            const current = now();
            const meta: StoredAudioMeta = {
                key,
                voice: payload.voice,
                ...(payload.source === undefined ? {} : {source: payload.source}),
                ...(payload.timings === undefined ? {} : {timings: payload.timings}),
                bytes,
                createdAt: current,
                expiresAt: current + Math.max(1, ttlMs),
            };
            const response = new Response(payload.audio.slice(0), {
                headers: {
                    'Content-Type': payload.contentType || 'audio/mpeg',
                    [META_HEADER]: encodeMeta(meta),
                },
            });
            try {
                await cache.put(buildCacheUrl(key), response);
                await pruneOverflow(cache, current);
            } catch {
                // 配额受限或隐私模式下写入失败不影响当前朗读。
            }
        },

        async delete(key: string): Promise<void> {
            const cache = await openCache();
            if (!cache) return;
            try {
                await cache.delete(buildCacheUrl(key));
            } catch {
                // 删除失败不影响后续运行。
            }
        },

        async clear(): Promise<void> {
            const storage = getCacheStorage();
            if (!storage) return;
            try {
                await storage.delete(cacheName);
            } catch {
                // 清理失败不影响后续运行。
            }
        },
    };
}
