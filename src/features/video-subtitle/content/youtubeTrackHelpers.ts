/**
 * @file src/features/video-subtitle/content/youtubeTrackHelpers.ts
 * 文件职责：提供 YouTube 字幕轨道记忆化缓存、/youtubei/v1/player 桥消息边界校验、pot 查询参数复用与 youtube-nocookie 域名对齐的共享工具。
 * 主要内容：校验来自 MAIN world 的最小化 player captionTracks 消息，按 videoId 有界缓存轨道与 pot 令牌，按 (root, videoId, scriptCount) 记忆化初始化脚本扫描以避免 1Hz 重复 JSON.parse，并在发起 timedtext 请求前校验 HTTPS 站点白名单与对齐同源主机。
 * 模块边界：本文件不直接监听 window 消息、不发起网络请求也不操作播放器 DOM；调用方负责来源校验、生命周期清理和翻译编排，确保 SPA 跨视频导航期间先到达的轨道与 pot 不被误清。
 */
import {buildYoutubeTimedTextUrl, chooseYoutubeCaptionTrack, extractYoutubeCaptionTracks, getYoutubeVideoId, type YoutubeCaptionTrack} from './youtubeSubtitleData';
import {isYoutubeTimedTextUrl, YOUTUBE_PLAYER_TRACKS_MESSAGE} from './youtubeTimedTextBridgeCore';
import {validateYoutubeTimedTextMessage, type ValidatedYoutubeTimedTextMessage} from './youtubeTimedTextMessage';

const YOUTUBE_HOST_PATTERN = /(^|\.)youtube\.com$/i;
const YOUTUBE_NOCOOKIE_HOST_PATTERN = /(^|\.)youtube-nocookie\.com$/i;
const MAX_CACHED_VIDEOS = 16;
const MAX_PLAYER_TRACK_COUNT = 64;
const MAX_POT_LENGTH = 512;

export function isYoutubeTimedTextHost(hostname: string): boolean {
    return YOUTUBE_HOST_PATTERN.test(hostname) || YOUTUBE_NOCOOKIE_HOST_PATTERN.test(hostname);
}

/** 校验 timedtext HTTPS 白名单，对齐 youtube/youtube-nocookie 同源主机并按需附加 pot 令牌。 */
export function normalizeYoutubeTimedTextRequestUrl(
    rawUrl: string,
    pageHostname: string,
    pot = '',
): string | null {
    let url: URL;
    try {
        url = new URL(rawUrl);
    } catch {
        return null;
    }
    if (url.protocol !== 'https:' || url.pathname !== '/api/timedtext' || !isYoutubeTimedTextHost(url.hostname)) {
        return null;
    }
    if (YOUTUBE_NOCOOKIE_HOST_PATTERN.test(pageHostname) && YOUTUBE_HOST_PATTERN.test(url.hostname)) {
        url.hostname = pageHostname;
    } else if (YOUTUBE_HOST_PATTERN.test(pageHostname) && YOUTUBE_NOCOOKIE_HOST_PATTERN.test(url.hostname)) {
        url.hostname = pageHostname;
    }
    if (pot && !url.searchParams.has('pot')) {
        url.searchParams.set('pot', pot);
    }
    return url.href;
}

export interface ValidatedYoutubePlayerTracksMessage {
    videoId: string;
    tracks: YoutubeCaptionTrack[];
}

/** 校验 MAIN world 转发的最小化 /youtubei/v1/player 字幕轨道消息，拒绝任意外部 URL 与跨视频污染。 */
export function validateYoutubePlayerTracksMessage(
    data: unknown,
    pageHref: string,
): ValidatedYoutubePlayerTracksMessage | null {
    try {
        if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
        const payload = data as Record<string, unknown>;
        if (payload.source !== 'fluent-read' || payload.type !== YOUTUBE_PLAYER_TRACKS_MESSAGE) return null;
        const pageUrl = new URL(pageHref);
        if ((pageUrl.protocol !== 'https:' && pageUrl.protocol !== 'http:') || !isYoutubeTimedTextHost(pageUrl.hostname)) {
            return null;
        }
        const videoId = typeof payload.videoId === 'string' ? payload.videoId : '';
        if (!videoId || videoId.length > 64) return null;
        const rawTracks = payload.captionTracks;
        if (!Array.isArray(rawTracks) || rawTracks.length === 0 || rawTracks.length > MAX_PLAYER_TRACK_COUNT) return null;

        const tracks: YoutubeCaptionTrack[] = [];
        for (const item of rawTracks) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
            const record = item as Record<string, unknown>;
            const baseUrl = typeof record.baseUrl === 'string' ? record.baseUrl : '';
            const languageCode = typeof record.languageCode === 'string' ? record.languageCode : '';
            if (!baseUrl || baseUrl.length > 32_768 || !languageCode || languageCode.length > 35) continue;
            if (!isYoutubeTimedTextUrl(baseUrl, pageHref)) continue;
            const parsed = new URL(baseUrl, pageHref);
            if (parsed.protocol !== 'https:') continue;
            const trackVideoId = parsed.searchParams.get('v');
            if (trackVideoId && trackVideoId !== videoId) continue;
            const kind = typeof record.kind === 'string' && record.kind.length <= 16 ? record.kind : undefined;
            const name = typeof record.name === 'string' && record.name.length <= 128 ? record.name : undefined;
            tracks.push({baseUrl: parsed.href, languageCode, kind, name});
        }
        return tracks.length > 0 ? {videoId, tracks} : null;
    } catch {
        return null;
    }
}

export interface YoutubeTrackStore {
    rememberPlayerTracks(videoId: string, tracks: YoutubeCaptionTrack[]): void;
    getCapturedTracks(videoId: string): YoutubeCaptionTrack[] | undefined;
    getTracks(root: ParentNode, videoId: string): YoutubeCaptionTrack[];
    rememberTimedTextPot(url: string): boolean;
    getPot(videoId: string): string;
    clear(): void;
}

function setBounded<T>(map: Map<string, T>, key: string, value: T): void {
    map.delete(key);
    map.set(key, value);
    while (map.size > MAX_CACHED_VIDEOS) {
        const oldest = map.keys().next().value as string;
        map.delete(oldest);
    }
}

/** 创建文档私有的 YouTube 轨道与 pot 令牌缓存，供原文轨与人工轨共享并消除重复 JSON.parse。 */
export function createYoutubeTrackStore(): YoutubeTrackStore {
    const playerTracks = new Map<string, YoutubeCaptionTrack[]>();
    const potTokens = new Map<string, string>();
    let scriptMemo = new WeakMap<ParentNode, {videoId: string; scriptCount: number; tracks: YoutubeCaptionTrack[]}>();

    return {
        rememberPlayerTracks(videoId, tracks) {
            if (!videoId || tracks.length === 0) return;
            setBounded(playerTracks, videoId, tracks);
        },
        getCapturedTracks(videoId) {
            return videoId ? playerTracks.get(videoId) : undefined;
        },
        getTracks(root, videoId) {
            const captured = videoId ? playerTracks.get(videoId) : undefined;
            if (captured) return captured;
            const scriptCount = root.querySelectorAll('script').length;
            const cached = scriptMemo.get(root);
            if (cached && cached.videoId === videoId && cached.scriptCount === scriptCount) {
                return cached.tracks;
            }
            const tracks = extractYoutubeCaptionTracks(root, videoId);
            scriptMemo.set(root, {videoId, scriptCount, tracks});
            return tracks;
        },
        rememberTimedTextPot(rawUrl) {
            try {
                const parsed = new URL(rawUrl);
                const videoId = parsed.searchParams.get('v') || '';
                const pot = parsed.searchParams.get('pot') || '';
                if (!videoId || videoId.length > 64 || !pot || pot.length > MAX_POT_LENGTH) return false;
                if (potTokens.get(videoId) === pot) return false;
                setBounded(potTokens, videoId, pot);
                return true;
            } catch {
                return false;
            }
        },
        getPot(videoId) {
            return videoId ? potTokens.get(videoId) || '' : '';
        },
        clear() {
            playerTracks.clear();
            potTokens.clear();
            scriptMemo = new WeakMap();
        },
    };
}

/** 结合 player 捕获轨、记忆化脚本提取与 pot 令牌生成安全的 timedtext 请求地址。 */
export function resolveYoutubeTimedTextUrl(
    root: ParentNode,
    location: Pick<Location, 'hostname' | 'pathname' | 'search'>,
    preferredLanguage: string | undefined,
    trackStore: YoutubeTrackStore,
): string | null {
    const videoId = getYoutubeVideoId(location);
    if (!videoId) return null;
    const track = chooseYoutubeCaptionTrack(trackStore.getTracks(root, videoId), preferredLanguage);
    if (!track) return null;
    try {
        return normalizeYoutubeTimedTextRequestUrl(buildYoutubeTimedTextUrl(track), location.hostname, trackStore.getPot(videoId));
    } catch {
        return null;
    }
}

export type YoutubeBridgeMessageOutcome =
    | {kind: 'player'; potChanged: false; refreshOriginal: boolean}
    | {kind: 'human'; potChanged: boolean; refreshOriginal: boolean}
    | {kind: 'original'; potChanged: boolean; entry: ValidatedYoutubeTimedTextMessage};

/** 统一校验并消费 YouTube player 轨道与 timedtext 桥消息，同时维护 pot 复用。 */
export function consumeYoutubeBridgeMessage(
    data: unknown,
    pageHref: string,
    trackStore: YoutubeTrackStore,
    ownsHumanUrl: (url: string) => boolean,
): YoutubeBridgeMessageOutcome | null {
    const playerTracks = validateYoutubePlayerTracksMessage(data, pageHref);
    if (playerTracks) {
        trackStore.rememberPlayerTracks(playerTracks.videoId, playerTracks.tracks);
        const url = new URL(pageHref);
        const currentVideoId = getYoutubeVideoId({hostname: url.hostname, pathname: url.pathname, search: url.search});
        return {kind: 'player', potChanged: false, refreshOriginal: playerTracks.videoId === currentVideoId};
    }
    const validated = validateYoutubeTimedTextMessage(data, pageHref);
    if (!validated) return null;
    const potChanged = trackStore.rememberTimedTextPot(validated.url);
    if (ownsHumanUrl(validated.url)) {
        return {kind: 'human', potChanged, refreshOriginal: potChanged};
    }
    return {kind: 'original', potChanged, entry: validated};
}
