/**
 * @file src/features/video-subtitle/content/hlsAudioRuntime.ts
 * 文件职责：将当前 X 视频的 HLS 音轨或完整 MP4 接入浏览器音频解码，为完整字幕提供 16 kHz PCM。
 * 主要内容：按媒体 ID、兄弟缩略图与推文 ID 唯一映射精准选择当前视频候选，扩容有界 LRU 缓存避免信息流淘汰，提高清单恢复并发并以零拷贝缓冲和按比例时长容差兼容 AudioContext/webkitAudioContext 与默认采样率回退，解码为单声道 PCM。
 * 模块边界：不修改用户 video 的播放状态；解码资源仅属于本次读取，页面切换或取消后必须释放。
 */
import {hasMp4AudioTrack, isXMediaUrl, readBoundedMediaResponse, readXHlsAudio} from './hlsAudio';
import {isXVideoMediaVariantUrl} from './xVideoSubtitleData';
import {resampleToWhisperAudio} from '../transcription';
import {buildVideoAiSubtitleVideoKey, type VideoAiSubtitleCacheSource} from '../transcriptionCache';

type AudioContextConstructor = new (contextOptions?: AudioContextOptions) => AudioContext;

const TWEET_ID_PATTERN = /^\d{5,24}$/;
const X_MEDIA_ID_PATTERN = /(?:ext_tw_video|amplify_video|tweet_video)(?:_thumb)?\/(\d+)/;
const MAX_MANIFEST_CACHE = 48;
const MAX_MEDIA_CACHE = 256;

export interface XHlsAudioStreamDescriptor {
    readonly platform: 'x';
    readonly sourceId?: string;
    readonly durationSeconds: number;
    readonly candidates: readonly {readonly url: string; readonly manifestText: string | null}[];
}

export interface XMediaRangeChunk {
    readonly bytes: Uint8Array<ArrayBuffer>;
    readonly totalBytes?: number;
    readonly status: number;
}

const DEFAULT_X_RANGE_MAX_BYTES = 4 * 1024 * 1024;

/** 为 X 媒体 CDN 提供有界匿名 Range 分片读取回退，拒绝非 X 域名或非法字节范围。 */
export async function readXMediaRangeChunk(
    url: string,
    range: {readonly start: number; readonly end?: number},
    signal: AbortSignal,
    fetchFn: typeof fetch = fetch,
    maxBytes: number = DEFAULT_X_RANGE_MAX_BYTES,
): Promise<XMediaRangeChunk> {
    if (!isXMediaUrl(url)) throw new Error('视频音轨地址不属于 X');
    if (!Number.isSafeInteger(range.start) || range.start < 0
        || (range.end !== undefined && (!Number.isSafeInteger(range.end) || range.end < range.start))) {
        throw new Error('无效的视频音轨字节范围');
    }
    const response = await fetchFn(url, {
        signal,
        credentials: 'omit',
        headers: {Range: `bytes=${range.start}-${range.end === undefined ? '' : range.end}`},
    });
    const contentRange = response.headers.get('content-range');
    const match = contentRange?.match(/\/(\d+)\s*$/);
    const totalBytes = match && Number.isSafeInteger(Number(match[1])) ? Number(match[1]) : undefined;
    const bytes = await readBoundedMediaResponse(response, maxBytes, signal);
    return {bytes, ...(totalBytes !== undefined ? {totalBytes} : {}), status: response.status};
}

function extractXMediaId(url: string): string | undefined {
    return url.match(X_MEDIA_ID_PATTERN)?.[1];
}

function extractTweetId(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    if (TWEET_ID_PATTERN.test(value)) return value;
    return value.match(/\/status\/(\d{5,24})(?:\/|$)/)?.[1];
}

function resolveDomThumbnailMediaId(video: HTMLMediaElement): string | undefined {
    let scope = video.parentElement;
    for (let depth = 0; scope && depth < 6; depth += 1, scope = scope.parentElement) {
        const videos = scope.querySelectorAll('video');
        if (videos.length !== 1 || videos[0] !== video) break;
        for (const image of scope.querySelectorAll<HTMLImageElement>('img[src]')) {
            const id = extractXMediaId(image.src);
            if (id) return id;
        }
        for (const node of scope.querySelectorAll<HTMLElement>('[style*="background"]')) {
            const id = extractXMediaId(node.getAttribute('style')!);
            if (id) return id;
        }
    }
    return undefined;
}

function resolveDomTweetId(video: HTMLMediaElement): string | undefined {
    const post = typeof video.closest === 'function' ? video.closest('article') : null;
    if (!post) return undefined;
    for (const link of post.querySelectorAll<HTMLAnchorElement>('a[href]')) {
        const id = extractTweetId(link.getAttribute('href')!);
        if (id) return id;
    }
    return undefined;
}

function withinDurationTolerance(expectedMs: number, actualMs: number): boolean {
    const toleranceMs = Math.min(3_500, Math.max(1_000, expectedMs * 0.06));
    return Math.abs(actualMs - expectedMs) <= toleranceMs;
}

function createDecodeAudioContext(): AudioContext | null {
    const AudioContextCtor = globalThis.AudioContext
        || (globalThis as typeof globalThis & {webkitAudioContext?: AudioContextConstructor}).webkitAudioContext;
    if (!AudioContextCtor) return null;
    try {
        return new AudioContextCtor({sampleRate: 16_000});
    } catch {
        return new AudioContextCtor();
    }
}

export class XHlsAudioReader {
    private readonly manifests = new Map<string, string>();
    private readonly manifestEpochs = new Map<string, number>();
    private readonly media = new Map<string, number>();
    private readonly tweetMedia = new Map<string, Set<string>>();
    private readonly previousMediaIds = new Set<string>();
    private mediaSwitchEpoch = 0;

    rememberMedia(url: string, bitrate?: unknown, tweetId?: unknown): void {
        if (!isXVideoMediaVariantUrl(url)) return;
        this.media.set(url, typeof bitrate === 'number' && Number.isFinite(bitrate) && bitrate > 0 ? bitrate : Infinity);
        if (this.media.size > MAX_MEDIA_CACHE) this.media.delete(this.media.keys().next().value!);
        if (typeof tweetId === 'string' && TWEET_ID_PATTERN.test(tweetId)) {
            const id = extractXMediaId(url)!;
            let group = this.tweetMedia.get(tweetId);
            if (!group) {
                group = new Set<string>();
                this.tweetMedia.set(tweetId, group);
                if (this.tweetMedia.size > MAX_MEDIA_CACHE) this.tweetMedia.delete(this.tweetMedia.keys().next().value!);
            }
            group.add(id);
        }
    }

    remember(url: string, text: string, epochOverride?: number): void {
        if (!isXMediaUrl(url) || !/\.m3u8(?:\?|$)/i.test(url)
            || text.length > 1_000_000 || !text.trim().startsWith('#EXTM3U')) return;
        this.manifests.set(url, text);
        const epoch = epochOverride !== undefined ? epochOverride : this.mediaSwitchEpoch;
        if (epochOverride === undefined || !this.manifestEpochs.has(url)) this.manifestEpochs.set(url, epoch);
        if (this.manifests.size > MAX_MANIFEST_CACHE) {
            const oldest = this.manifests.keys().next().value!;
            this.manifests.delete(oldest);
            this.manifestEpochs.delete(oldest);
        }
    }

    /** 信息流切换视频后递增媒体代际并登记旧媒体 ID，防止新视频缺失身份时误用上一条视频的清单或性能资源。 */
    noteMediaSwitch(previousIdentity?: VideoAiSubtitleCacheSource | null, previousSource = ''): void {
        const identityKey = previousIdentity ? buildVideoAiSubtitleVideoKey(previousIdentity) : null;
        const candidates = [
            extractXMediaId(previousSource),
            extractXMediaId(typeof previousIdentity?.poster === 'string' ? previousIdentity.poster : ''),
            extractXMediaId(typeof previousIdentity?.directSource === 'string' ? previousIdentity.directSource : ''),
            identityKey?.startsWith('media:') ? identityKey.slice('media:'.length) : undefined,
        ];
        for (const id of candidates) {
            if (!id) continue;
            this.previousMediaIds.add(id);
            if (this.previousMediaIds.size > MAX_MEDIA_CACHE) this.previousMediaIds.delete(this.previousMediaIds.keys().next().value!);
        }
        this.mediaSwitchEpoch += 1;
    }

    reset(): void {
        this.manifests.clear();
        this.manifestEpochs.clear();
        this.media.clear();
        this.tweetMedia.clear();
        this.previousMediaIds.clear();
        this.mediaSwitchEpoch = 0;
    }

    private async recoverManifest(urls: string[], signal: AbortSignal): Promise<void> {
        if (urls.every(url => this.manifests.has(url))) return;
        const scope = new AbortController();
        const abort = () => scope.abort();
        signal.addEventListener('abort', abort, {once: true});
        const timer = setTimeout(abort, 5000);
        try {
            const pending = urls.slice(-6).reverse().filter(url => !this.manifests.has(url));
            let index = 0;
            const worker = async () => {
                while (index < pending.length && !scope.signal.aborted) {
                    const url = pending[index++];
                    try {
                        const response = await fetch(url, {signal: scope.signal, credentials: 'omit'});
                        const bytes = await readBoundedMediaResponse(response, 1_000_000, scope.signal);
                        if (scope.signal.aborted) return;
                        this.remember(url, new TextDecoder().decode(bytes));
                    } catch {
                        // 并行发现让一个旧 URL 卡住时，其他当前媒体清单仍有机会恢复。
                    }
                }
            };
            const workers = Math.min(3, pending.length);
            await Promise.all(Array.from({length: workers}, worker));
        } finally {
            clearTimeout(timer);
            signal.removeEventListener('abort', abort);
            scope.abort();
        }
    }

    private async collectCandidates(
        video: HTMLMediaElement,
        signal: AbortSignal,
        identity?: VideoAiSubtitleCacheSource,
    ): Promise<{sourceId?: string; candidates: [string, string | null][]} | null> {
        const identityKey = identity ? buildVideoAiSubtitleVideoKey(identity) : null;
        const tweetId = extractTweetId(identity?.tweetId) || extractTweetId(identity?.statusUrl)
            || extractTweetId(identity?.tweetUrl) || resolveDomTweetId(video);
        const mappedTweetIds = tweetId ? this.tweetMedia.get(tweetId) : undefined;
        const tweetMediaId = mappedTweetIds?.size === 1 ? mappedTweetIds.values().next().value : undefined;
        const sourceId = extractXMediaId(video.currentSrc || video.src)
            || extractXMediaId((video as HTMLVideoElement).poster || '')
            || (identityKey?.startsWith('media:') ? identityKey.slice('media:'.length) : undefined)
            || resolveDomThumbnailMediaId(video)
            || tweetMediaId;
        const isAllowedUnidentifiedManifest = (url: string): boolean => {
            if (this.mediaSwitchEpoch === 0) return true;
            if (this.manifestEpochs.get(url) !== this.mediaSwitchEpoch) return false;
            const id = extractXMediaId(url);
            return !id || !this.previousMediaIds.has(id);
        };
        // 首页并行预加载多个视频，MSE 地址不能复制。页面桥只捕获 Fetch/XHR
        // 文本响应，浏览器直接加载或 arraybuffer 清单需要从资源时序补读。
        // 有媒体 ID 时只读取这一组；没有 ID 且已切过视频时拒绝回退旧代际清单或历史资源，避免识别上一条视频。
        const urls = [...new Set([
            ...(sourceId ? this.manifests.keys() : [...this.manifests.keys()].filter(isAllowedUnidentifiedManifest)),
            // 被动时间线里只有一个视频也不能证明属于当前播放器；公开元数据
            // 仅在已有稳定 media ID 时参加选择，缺失身份仍沿用已加载单组规则。
            ...(sourceId ? this.media.keys() : []),
            video.currentSrc || video.src,
            ...(!sourceId && this.mediaSwitchEpoch > 0 ? [] : performance.getEntriesByType('resource').map(entry => entry.name)),
        ])].filter(url => isXMediaUrl(url) && /\.(?:m3u8|mp4)(?:\?|$)/i.test(url)
            && (!sourceId || extractXMediaId(url) === sourceId));
        const groups = new Set(urls.map(url => extractXMediaId(url) || new URL(url).pathname.split('/').slice(0, -1).join('/')));
        if (groups.size !== 1 || signal.aborted) return null;
        await this.recoverManifest(urls.filter(url => /\.m3u8(?:\?|$)/i.test(url)), signal);
        // MSE 只暴露 blob 地址；在唯一媒体组明确时使用已捕获清单，拒绝猜测多个推荐视频。
        const priority = (text: string) => /#EXT-X-MEDIA:.*TYPE=AUDIO/.test(text) ? 0 : /#EXT-X-STREAM-INF:/.test(text) ? 1 : 2;
        const hlsCandidates: [string, string | null][] = [...this.manifests].reverse()
            .filter(([url]) => sourceId ? extractXMediaId(url) === sourceId : isAllowedUnidentifiedManifest(url))
            .sort((a, b) => priority(a[1]!) - priority(b[1]!));
        const mp4Candidates: [string, string | null][] = urls.filter(url => /\.mp4(?:\?|$)/i.test(url))
            .sort((a, b) => (this.media.get(a) ?? Infinity) - (this.media.get(b) ?? Infinity))
            .slice(0, 3).map(url => [url, null]);
        // 一个主清单失败后立即尝试低码率完整媒体，避免两份坏 HLS 连续
        // 耗尽总预算，导致已恢复的 MP4 永远没有执行机会。
        const firstHls = hlsCandidates.shift();
        const firstMp4 = mp4Candidates.shift();
        const candidates = [...(firstHls ? [firstHls] : []), ...(firstMp4 ? [firstMp4] : []), ...hlsCandidates, ...mp4Candidates].slice(0, 6);
        const ids = new Set(candidates.map(([url]) => extractXMediaId(url) || new URL(url).pathname.split('/').slice(0, -1).join('/')));
        if (ids.size !== 1 || signal.aborted) return null;
        return {sourceId, candidates};
    }

    /** 返回轻量媒体流描述符，供 Offscreen 直接以匿名 CORS 流式读取，避免在内容脚本整文件下载。 */
    async resolveDescriptor(
        video: HTMLMediaElement,
        signal: AbortSignal,
        identity?: VideoAiSubtitleCacheSource,
    ): Promise<XHlsAudioStreamDescriptor | null> {
        const resolved = await this.collectCandidates(video, signal, identity);
        if (!resolved) return null;
        return {
            platform: 'x',
            ...(resolved.sourceId ? {sourceId: resolved.sourceId} : {}),
            durationSeconds: Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0,
            candidates: resolved.candidates.map(([url, manifestText]) => ({url, manifestText})),
        };
    }

    async read(video: HTMLMediaElement, signal: AbortSignal, identity?: VideoAiSubtitleCacheSource): Promise<Float32Array | null> {
        const resolved = await this.collectCandidates(video, signal, identity);
        if (!resolved) return null;
        const {candidates} = resolved;
        // 主清单提供音频 rendition；不能因为高清纯视频子清单更新更晚就优先选择它。
        // 同类清单保留新版本优先，读取或解码失败后继续尝试同媒体的其他清单。
        const scope = new AbortController();
        const abort = () => scope.abort();
        signal.addEventListener('abort', abort, {once: true});
        // 单条 HLS 自带 30 秒上限；外层保留第二条候选的机会，避免第一个
        // 过期/卡住的地址恰好耗尽全部预算，导致 MP4 或备用清单永远无法读取。
        const readTimer = setTimeout(abort, 60_000);
        let context: AudioContext | null = null;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let cancelDecode: (() => void) | undefined;
        const close = () => { if (context && context.state !== 'closed') void context.close().catch(() => undefined); };
        signal.addEventListener('abort', close, {once: true});
        scope.signal.addEventListener('abort', close, {once: true});
        try {
            for (const [url, text] of candidates) {
                if (signal.aborted || scope.signal.aborted) return null;
                try {
                    const result = text !== null ? await readXHlsAudio(url, text, scope.signal, fetch)
                        : await this.readMp4(url, video.duration, scope.signal);
                    if (!result || signal.aborted || scope.signal.aborted) continue;
                    if (Number.isFinite(video.duration) && !withinDurationTolerance(video.duration * 1000, result.durationMs)) continue;
                    context = createDecodeAudioContext();
                    if (!context) return null;
                    const decoded = await Promise.race([
                        context.decodeAudioData(
                            result.bytes.buffer instanceof ArrayBuffer && result.bytes.byteOffset === 0 && result.bytes.byteLength === result.bytes.buffer.byteLength
                                ? result.bytes.buffer
                                : result.bytes.slice().buffer,
                        ),
                        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('音轨解码超时')), 10_000); }),
                        new Promise<never>((_, reject) => {
                            cancelDecode = () => reject(new Error('音轨解码已取消'));
                            scope.signal.addEventListener('abort', cancelDecode, {once: true});
                        }),
                    ]);
                    if (signal.aborted || scope.signal.aborted) return null;
                    if (decoded.numberOfChannels === 0 || !withinDurationTolerance(result.durationMs, decoded.duration * 1000)) continue;
                    const channels = Array.from({length: decoded.numberOfChannels}, (_, index) => decoded.getChannelData(index));
                    const pcm = resampleToWhisperAudio(channels, decoded.sampleRate, 16_000);
                    if (pcm.length > 0) return pcm;
                } catch {
                    // 下载成功不等于音频可解码；过期、纯视频或不兼容音轨都继续重试。
                } finally {
                    if (timer) clearTimeout(timer);
                    if (cancelDecode) scope.signal.removeEventListener('abort', cancelDecode);
                    cancelDecode = undefined;
                    timer = undefined;
                    close();
                    context = null;
                }
            }
            return null;
        }
        finally {
            if (timer) clearTimeout(timer);
            if (cancelDecode) scope.signal.removeEventListener('abort', cancelDecode);
            clearTimeout(readTimer);
            signal.removeEventListener('abort', abort);
            scope.abort();
            signal.removeEventListener('abort', close);
            scope.signal.removeEventListener('abort', close);
            close();
        }
    }

    private async readMp4(url: string, duration: number, signal: AbortSignal): Promise<{bytes: Uint8Array<ArrayBuffer>; durationMs: number} | null> {
        if (signal.aborted || !Number.isFinite(duration) || duration <= 0 || duration > 20 * 60) return null;
        const scope = new AbortController();
        const abort = () => scope.abort();
        signal.addEventListener('abort', abort, {once: true});
        const timer = setTimeout(abort, 20_000);
        try {
            const response = await fetch(url, {signal: scope.signal, credentials: 'omit'});
            const bytes = await readBoundedMediaResponse(response, 32 * 1024 * 1024, scope.signal);
            // 资源时序里同时有只有 moov 的视频初始化 MP4；完整读取也不能
            // 证明存在音频。与 HLS 一样必须先校验真实音轨，再交给浏览器解码。
            return hasMp4AudioTrack(bytes) ? {bytes, durationMs: duration * 1000} : null;
        } catch { return null; }
        finally {
            clearTimeout(timer);
            signal.removeEventListener('abort', abort);
            scope.abort();
        }
    }
}
