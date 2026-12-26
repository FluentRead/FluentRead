/**
 * @file src/features/video-subtitle/content/courseCaptionSource.ts
 * 文件职责：读取 B 站、Udemy、edX 与 Coursera 的完整原文时间轴，并隔离换课、语言变化及关闭后的迟到结果。
 * 主要内容：支持动态解析当前页面基准地址以兼容 SPA 导航；复用有界字幕传输并对瞬态网络/5xx/超时执行有界退避重试；B 站优先复用桥接捕获的 wbi/v2 轨道元数据并在目标语言切换时本地重排与复用已抓轨道，无捕获时保留无签名空列表延迟复查；Udemy 有界缓存课程 id/locale，edX 读取当前块语言，Coursera 读取公开 WebVTT 字幕。
 * 模块边界：只依赖注入的网页读取端口，不翻译、不保存账号数据或音视频；同一媒体身份只保留一份在途请求、延迟复查和成功时间轴。
 */
import {captionRecord, chooseBilibiliCaption, chooseUdemyCaption, parseCourseCaptionJson, type CourseCaptionRequest, type CourseCaptionTrack} from './courseCaptionData';
import {readVideoCaptionText} from './subtitleTransport';
import {parseWebVttSubtitleResponse} from './xVideoSubtitleData';
import type {VideoSubtitleCue} from './youtubeSubtitleData';

export type CourseCaptionStatus = 'idle' | 'loading' | 'ready' | 'empty' | 'error';
export interface CourseCaptionSourcePorts {
    base: URL | (() => URL);
    fetch: typeof fetch;
    manifest(part: string, signal: AbortSignal): Promise<number>;
    resources(): string[];
    capturedSubtitles?(cid: number, signal: AbortSignal, refresh: boolean): readonly unknown[] | null | Promise<readonly unknown[] | null>;
    changed(): void;
}

interface CourseCaptionLoadResult {
    language: string;
    cues: VideoSubtitleCue[];
    bilibiliUnsignedCid?: number;
}

const TRANSIENT_RETRY_DELAYS_MS = [800, 2000] as const;
const BILIBILI_SIGNED_RECHECK_DELAY_MS = 1500;
const MAX_UDEMY_COURSE_CACHE = 64;

function isTransientCourseCaptionError(error: unknown): boolean {
    if (error instanceof TypeError) return true;
    if (typeof error === 'object' && error !== null) {
        const candidate = error as {name?: unknown; statusCode?: unknown};
        if (candidate.name === 'TimeoutError') return true;
        if (typeof candidate.statusCode === 'number'
            && (candidate.statusCode === 429 || (candidate.statusCode >= 500 && candidate.statusCode <= 599))) {
            return true;
        }
    }
    if (!(error instanceof Error)) return false;
    return /超时|timeout|（(?:429|5\d{2})）|\b(?:429|5\d{2})\b/i.test(error.message);
}

function waitWithAbort(delayMs: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal.reason);
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, delayMs);
        signal.addEventListener('abort', onAbort, {once: true});
    });
}

export class CourseCaptionSource {
    status: CourseCaptionStatus = 'idle';
    cues: VideoSubtitleCue[] = [];
    language = '';
    private identity = '';
    private sourceLanguage = '';
    private targetLanguage = '';
    private bilibiliTracks: {cid: number; tracks: readonly unknown[]} | null = null;
    private selectedTrackUrl = '';
    private readonly bilibiliCueCache = new Map<string, VideoSubtitleCue[]>();
    private readonly udemyCourseCache = new Map<string, {id: number; locale: string}>();
    private controller: AbortController | null = null;
    private recheckTimer: ReturnType<typeof setTimeout> | null = null;
    constructor(private readonly ports: CourseCaptionSourcePorts) {}

    sync(request: CourseCaptionRequest | null, mediaKey: string): void {
        const key = request ? `${mediaKey}:${request.key}` : '';
        if (key === this.identity) {
            if (request?.platform === 'bilibili' && request.target !== this.targetLanguage) {
                this.rerankBilibiliTarget(request.target);
            }
            return;
        }
        this.clear(); this.identity = key;
        if (!request) return;
        this.sourceLanguage = request.language;
        this.targetLanguage = request.target ?? '';
        this.runLoad(request, signal => this.load(request, signal));
    }
    clear(): void {
        this.clearRecheckTimer();
        this.abortController();
        this.identity = ''; this.sourceLanguage = ''; this.targetLanguage = '';
        this.bilibiliTracks = null; this.selectedTrackUrl = ''; this.bilibiliCueCache.clear();
        this.cues = []; this.language = ''; this.status = 'idle';
    }
    retry(): void { this.clear(); }

    private runLoad(_request: CourseCaptionRequest, loader: (signal: AbortSignal) => Promise<CourseCaptionLoadResult>): void {
        this.abortController();
        const controller = this.controller = new AbortController();
        this.status = 'loading';
        void this.loadWithRetry(loader, controller.signal).then(result => {
            if (controller.signal.aborted || this.controller !== controller) return;
            this.cues = result.cues; this.language = result.language;
            if (!result.cues.length && result.bilibiliUnsignedCid !== undefined) {
                this.status = 'loading';
                this.scheduleBilibiliRecheck(_request, result.bilibiliUnsignedCid);
                return;
            }
            this.status = result.cues.length ? 'ready' : 'empty';
        }).catch(() => {
            if (!controller.signal.aborted && this.controller === controller) this.status = 'error';
        }).finally(() => {
            if (!controller.signal.aborted && this.controller === controller) {
                this.controller = null;
                if (this.status !== 'loading') this.ports.changed();
            }
        });
    }

    private rerankBilibiliTarget(nextTarget?: string): void {
        this.targetLanguage = nextTarget ?? '';
        if (!this.bilibiliTracks) return;
        const track = chooseBilibiliCaption(this.bilibiliTracks.tracks, this.resolveBase(), this.sourceLanguage, this.targetLanguage);
        if (!track || (track.url === this.selectedTrackUrl && (this.status === 'ready' || this.status === 'loading'))) return;
        const cached = this.bilibiliCueCache.get(track.url);
        if (cached) {
            this.abortController();
            this.selectedTrackUrl = track.url;
            this.cues = cached;
            this.language = track.language;
            this.status = 'ready';
            this.ports.changed();
            return;
        }
        this.selectedTrackUrl = track.url;
        this.cues = [];
        this.language = '';
        this.runLoad(
            {platform: 'bilibili', key: this.identity, id: '', language: this.sourceLanguage, target: this.targetLanguage, url: ''},
            signal => this.fetchBilibiliTrack(track, signal),
        );
    }

    private clearRecheckTimer(): void {
        if (this.recheckTimer !== null) {
            clearTimeout(this.recheckTimer);
            this.recheckTimer = null;
        }
    }

    private abortController(): void {
        this.controller?.abort();
        this.controller = null;
    }

    private resolveBase(): URL {
        return typeof this.ports.base === 'function' ? this.ports.base() : this.ports.base;
    }

    private findSignedBilibiliUrl(cid: number): string | undefined {
        return [...this.ports.resources()].reverse().find(value => {
            try {
                const url = new URL(value);
                if (url.origin !== 'https://api.bilibili.com' || url.searchParams.get('cid') !== String(cid)) return false;
                return url.pathname === '/x/player/wbi/v2'
                    || (url.pathname === '/x/player/v2' && Boolean(url.searchParams.get('w_rid')));
            } catch { return false; }
        });
    }

    private readText(url: string, signal: AbortSignal, maxBytes = 8_000_000): Promise<string> {
        const base = this.resolveBase();
        return readVideoCaptionText(url, this.ports.fetch, {
            signal,
            credentials: new URL(url).origin === base.origin || new URL(url).hostname === 'api.bilibili.com' ? 'include' : 'omit',
            maxBytes,
        });
    }

    private async readJson(url: string, signal: AbortSignal): Promise<Record<string, unknown>> {
        return captionRecord(JSON.parse(await this.readText(url, signal, 2_000_000)));
    }

    private async fetchBilibiliTrack(track: CourseCaptionTrack, signal: AbortSignal): Promise<{language: string; cues: VideoSubtitleCue[]}> {
        const cues = parseCourseCaptionJson('bilibili', JSON.parse(await this.readText(track.url, signal)));
        if (!cues.length) throw new Error('平台字幕内容暂不可用');
        signal.throwIfAborted();
        this.bilibiliCueCache.set(track.url, cues);
        return {language: track.language, cues};
    }

    private async loadBilibiliFromTracks(
        cid: number,
        tracks: readonly unknown[],
        signal: AbortSignal,
    ): Promise<{language: string; cues: VideoSubtitleCue[]}> {
        signal.throwIfAborted();
        this.bilibiliTracks = {cid, tracks};
        const track = chooseBilibiliCaption(tracks, this.resolveBase(), this.sourceLanguage, this.targetLanguage);
        if (!track) throw new Error('平台字幕轨道暂不可用');
        this.selectedTrackUrl = track.url;
        return this.fetchBilibiliTrack(track, signal);
    }

    private async loadBilibiliFromUrl(
        cid: number,
        url: string,
        signal: AbortSignal,
    ): Promise<{language: string; cues: VideoSubtitleCue[]}> {
        const response = await this.readJson(url, signal);
        if (response.code !== 0) throw new Error('无法读取平台字幕');
        const data = captionRecord(response.data);
        if (data.cid !== cid) throw new Error('字幕媒体身份不匹配');
        const tracks = captionRecord(data.subtitle).subtitles;
        if (!Array.isArray(tracks)) throw new Error('无法读取平台字幕列表');
        if (!tracks.length) return {language: '', cues: []};
        return this.loadBilibiliFromTracks(cid, tracks, signal);
    }

    private scheduleBilibiliRecheck(_request: CourseCaptionRequest, cid: number): void {
        this.clearRecheckTimer();
        this.recheckTimer = setTimeout(() => {
            this.recheckTimer = null;
            this.abortController();
            const controller = this.controller = new AbortController();
            const resolveRecheck = async (): Promise<{language: string; cues: VideoSubtitleCue[]} | null> => {
                const captured = await this.ports.capturedSubtitles?.(cid, controller.signal, true);
                if (controller.signal.aborted || this.controller !== controller) return null;
                if (Array.isArray(captured)) {
                    return captured.length ? this.loadBilibiliFromTracks(cid, captured, controller.signal) : {language: '', cues: []};
                }
                const signed = this.findSignedBilibiliUrl(cid);
                return signed ? this.loadBilibiliFromUrl(cid, signed, controller.signal) : {language: '', cues: []};
            };
            void resolveRecheck().then(result => {
                if (!result || controller.signal.aborted || this.controller !== controller) return;
                if (result.cues.length) {
                    this.cues = result.cues;
                    this.language = result.language;
                    this.status = 'ready';
                } else {
                    this.status = 'empty';
                }
                this.ports.changed();
            }).catch(() => {
                if (!controller.signal.aborted && this.controller === controller) {
                    // 延迟复查失败时收敛为空状态，避免停留在 loading 永久阻塞回退。
                    this.status = 'empty';
                    this.ports.changed();
                }
            }).finally(() => {
                if (this.controller === controller) this.controller = null;
            });
        }, BILIBILI_SIGNED_RECHECK_DELAY_MS);
    }

    private async loadWithRetry(loader: (signal: AbortSignal) => Promise<CourseCaptionLoadResult>, signal: AbortSignal): Promise<CourseCaptionLoadResult> {
        let attempt = 0;
        while (true) {
            try {
                return await loader(signal);
            } catch (error) {
                if (attempt >= TRANSIENT_RETRY_DELAYS_MS.length || !isTransientCourseCaptionError(error)) {
                    throw error;
                }
                await waitWithAbort(TRANSIENT_RETRY_DELAYS_MS[attempt]!, signal);
                attempt += 1;
            }
        }
    }

    private async loadUdemyCourse(base: URL, slug: string, signal: AbortSignal): Promise<{id: number; locale: string}> {
        const cacheKey = `${base.origin}|${slug}`;
        const cached = this.udemyCourseCache.get(cacheKey);
        if (cached) {
            this.udemyCourseCache.delete(cacheKey);
            this.udemyCourseCache.set(cacheKey, cached);
            return cached;
        }
        const course = await this.readJson(`${base.origin}/api-2.0/courses/${encodeURIComponent(slug)}/?fields[course]=id,locale`, signal);
        if (!Number.isSafeInteger(course.id) || Number(course.id) <= 0) throw new Error('无法读取课程');
        const locale = captionRecord(course.locale).locale;
        if (typeof locale !== 'string' || !locale) throw new Error('无法读取课程原语言');
        const entry = {id: Number(course.id), locale};
        if (this.udemyCourseCache.size >= MAX_UDEMY_COURSE_CACHE) {
            this.udemyCourseCache.delete(this.udemyCourseCache.keys().next().value!);
        }
        this.udemyCourseCache.set(cacheKey, entry);
        return entry;
    }

    private async load(request: CourseCaptionRequest, signal: AbortSignal): Promise<CourseCaptionLoadResult> {
        const base = this.resolveBase();
        if (request.platform === 'bilibili') {
            const cid = await this.ports.manifest(request.id, signal);
            const captured = await this.ports.capturedSubtitles?.(cid, signal, false);
            if (Array.isArray(captured)) {
                return captured.length ? this.loadBilibiliFromTracks(cid, captured, signal) : {language: '', cues: []};
            }
            const signed = this.findSignedBilibiliUrl(cid);
            const id = request.id.split(':')[0];
            const queryKey = id.startsWith('av') ? `aid=${id.slice(2)}`
                : id.startsWith('ep') ? `ep_id=${id.slice(2)}`
                : id.startsWith('ss') ? `season_id=${id.slice(2)}`
                : `bvid=${id}`;
            const url = signed || `https://api.bilibili.com/x/player/v2?cid=${cid}&${queryKey}`;
            const result = await this.loadBilibiliFromUrl(cid, url, signal);
            return !result.cues.length && !signed ? {...result, bilibiliUnsignedCid: cid} : result;
        }
        if (request.platform === 'udemy') {
            const [slug, lecture] = request.id.split('/');
            const course = await this.loadUdemyCourse(base, slug, signal);
            const data = await this.readJson(`${base.origin}/api-2.0/users/me/subscribed-courses/${course.id}/lectures/${lecture}/?fields[lecture]=asset&fields[asset]=captions`, signal);
            const captions = captionRecord(data.asset).captions;
            if (!Array.isArray(captions)) throw new Error('无法读取课程字幕');
            const track = chooseUdemyCaption(captions, course.locale, base);
            if (!track) return {language: '', cues: []};
            const body = await this.readText(track.url, signal);
            if (!body.replace(/^\uFEFF/, '').startsWith('WEBVTT')) throw new Error('无效的课程字幕');
            return {language: track.language, cues: parseWebVttSubtitleResponse(body)};
        }
        if (import.meta.env.BROWSER !== 'userscript' && request.platform === 'coursera') {
            const body = await this.readText(request.url, signal);
            if (!body.replace(/^\uFEFF/u, '').startsWith('WEBVTT')) throw new Error('无效的课程字幕');
            return {language: request.language, cues: parseWebVttSubtitleResponse(body)};
        }
        return {language: request.language, cues: parseCourseCaptionJson('edx', JSON.parse(await this.readText(request.url, signal)))};
    }
}
