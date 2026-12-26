/**
 * @file src/features/video-subtitle/content/bilibiliAudio.ts
 * 文件职责：为 B 站当前分 P 读取独立 DASH 音轨并解码成本地识别 PCM。
 * 主要内容：复用播放器身份桥，提取官方 AAC 主地址与备用 CDN 地址（backupUrl/backup_url）及多码率候选并在瞬时失败时顺序故障转移，禁止跨站重定向，在下载前核对接口时长，限制体积、总读取时间与有界解码超时，以 subarray 安全切片传入解码器并丢弃迟到解码。
 * 模块边界：不修改可见播放器、不读取登录凭据、不上传音频；只读取当前账号可播放的普通视频。
 */
import {captionRecord, isBilibiliBangumiPart} from './courseCaptionData';
import {readVideoCaptionText} from './subtitleTransport';
import {readBoundedMediaResponse} from './hlsAudio';
import {resampleToWhisperAudio} from '../transcription';
import {VIDEO_AI_SAMPLE_RATE} from './video-ai/audioWindow';

const MAX_BILIBILI_AUDIO_SECONDS = 20 * 60;
const BILIBILI_DECODE_TIMEOUT_MS = 30_000;

function normalizeOfficialBilibiliAudioUrl(source: unknown): string | null {
    if (typeof source !== 'string' || !source) return null;
    try {
        const url = new URL(source);
        if (url.protocol === 'https:' && !url.username && !url.password && (!url.port || url.port === '443')
            && /(^|\.)(?:bilivideo\.com|bilivideo\.cn|hdslb\.com)$/.test(url.hostname)) return url.href;
    } catch { /* 非法媒体地址不进入网络层。 */ }
    return null;
}

export function chooseBilibiliAudioCandidates(value: unknown): string[] {
    const audio = captionRecord(captionRecord(value).dash).audio;
    if (!Array.isArray(audio)) throw new Error('当前视频没有可读取的独立音轨');
    // AAC 可由浏览器原生解码；按带宽升序排列以控制完整解码内存，并收集备用 CDN 节点做故障转移。
    const candidates = audio.map(captionRecord).filter(item => typeof item.codecs === 'string' && item.codecs.startsWith('mp4a'))
        .sort((a, b) => Number(a.bandwidth) - Number(b.bandwidth));
    const urls: string[] = [];
    const seen = new Set<string>();
    const addUrl = (raw: unknown) => {
        const valid = normalizeOfficialBilibiliAudioUrl(raw);
        if (valid && !seen.has(valid)) {
            seen.add(valid);
            urls.push(valid);
        }
    };
    for (const item of candidates) {
        addUrl(item.baseUrl || item.base_url);
        const backups = item.backupUrl || item.backup_url;
        if (Array.isArray(backups)) {
            for (const backup of backups) addUrl(backup);
        } else if (typeof backups === 'string') {
            addUrl(backups);
        }
    }
    if (urls.length === 0) throw new Error('当前视频没有可解码的官方 AAC 音轨');
    return urls;
}

export interface BilibiliAudioPorts {
    fetch: typeof fetch;
    manifest(part: string, signal: AbortSignal): Promise<number>;
    decode(audio: ArrayBuffer): Promise<AudioBuffer>;
}

export interface BilibiliAudioStreamDescriptor {
    readonly platform: 'bilibili';
    readonly part: string;
    readonly cid: number;
    readonly bangumi: boolean;
    readonly durationSeconds: number;
    readonly candidateUrls: readonly string[];
}

export interface BilibiliAudioDescriptorOptions {
    readonly streaming?: boolean;
}

export interface BilibiliAudioRangeRequest {
    readonly start: number;
    readonly end?: number;
}

export interface BilibiliAudioRangeChunk {
    readonly bytes: Uint8Array<ArrayBuffer>;
    readonly totalBytes?: number;
    readonly status: number;
}

const DEFAULT_BILIBILI_RANGE_MAX_BYTES = 4 * 1024 * 1024;

function parseContentRangeTotal(header: string | null): number | undefined {
    if (!header) return undefined;
    const match = header.match(/\/(\d+)\s*$/);
    if (!match) return undefined;
    const total = Number(match[1]);
    return Number.isSafeInteger(total) && total >= 0 ? total : undefined;
}

async function resolveDescriptorWithSignal(
    part: string,
    video: HTMLMediaElement,
    signal: AbortSignal,
    ports: Pick<BilibiliAudioPorts, 'fetch' | 'manifest'>,
    options: BilibiliAudioDescriptorOptions = {},
): Promise<BilibiliAudioStreamDescriptor> {
    const bangumi = isBilibiliBangumiPart(part);
    if (!bangumi && !/^(?:BV[\dA-Za-z]{10}|av\d+):[1-9]\d*$/.test(part)) throw new Error('无法确定当前视频分 P');
    const duration = video.duration;
    const allowLong = options.streaming === true;
    if (!Number.isFinite(duration) || duration <= 0 || (!allowLong && duration > MAX_BILIBILI_AUDIO_SECONDS)) {
        throw new Error('本地 AI 字幕仅支持 20 分钟以内的视频');
    }
    signal.throwIfAborted();
    const cid = await ports.manifest(part, signal);
    signal.throwIfAborted();
    if (!Number.isSafeInteger(cid) || cid <= 0) throw new Error('无效的视频分 P 身份');
    const id = part.split(':')[0];
    const url = new URL(bangumi ? 'https://api.bilibili.com/pgc/player/web/playurl' : 'https://api.bilibili.com/x/player/playurl');
    const idParam = bangumi
        ? {[id.startsWith('ep') ? 'ep_id' : 'season_id']: id.slice(2)}
        : {[id.startsWith('av') ? 'avid' : 'bvid']: id.startsWith('av') ? id.slice(2) : id};
    url.search = new URLSearchParams({cid: String(cid), ...idParam, fnval: '16', fnver: '0', qn: '16', fourk: '0'}).toString();
    const response = captionRecord(JSON.parse(await readVideoCaptionText(url.href,
        (input, init) => ports.fetch(input, {...init, redirect: 'error'}),
        {signal, credentials: 'include', maxBytes: 2_000_000})));
    if (response.code !== 0) throw new Error('无法读取当前视频音轨，请确认视频可播放后重试');
    const payload = bangumi && response.result ? captionRecord(response.result) : captionRecord(response.data);
    if (Boolean(payload.is_drm) || Boolean(payload.drm_tech_type)) {
        throw new Error('当前番剧受 DRM 保护，无法读取独立音轨');
    }
    const declaredDuration = typeof payload.timelength === 'number' ? payload.timelength / 1000 : captionRecord(payload.dash).duration;
    if (typeof declaredDuration !== 'number' || !Number.isFinite(declaredDuration) || declaredDuration <= 0
        || (!allowLong && declaredDuration > MAX_BILIBILI_AUDIO_SECONDS) || Math.abs(declaredDuration - duration) > 2) {
        throw new Error('接口音轨时长与当前视频不匹配');
    }
    const candidateUrls = chooseBilibiliAudioCandidates(payload);
    return {
        platform: 'bilibili',
        part,
        cid,
        bangumi,
        durationSeconds: declaredDuration,
        candidateUrls,
    };
}

/** 阶段一：在内容脚本保留携带当前账号 Cookie 的轻量 playurl JSON 请求，返回官方 DASH 音轨流描述符供 Offscreen 直连或 Range 回退。 */
export async function resolveBilibiliAudioStreamDescriptor(
    part: string,
    video: HTMLMediaElement,
    signal: AbortSignal,
    ports: Pick<BilibiliAudioPorts, 'fetch' | 'manifest'>,
    options: BilibiliAudioDescriptorOptions = {},
): Promise<BilibiliAudioStreamDescriptor> {
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal.throwIfAborted();
    signal.addEventListener('abort', abort, {once: true});
    const timeout = setTimeout(() => controller.abort(new Error('B 站音轨读取超时，请重试')), 90_000);
    try {
        return await resolveDescriptorWithSignal(part, video, controller.signal, ports, options);
    } finally {
        clearTimeout(timeout);
        signal.removeEventListener('abort', abort);
    }
}

/** 阶段二（Safari 或 DNR 不可用回退）：按字节范围抓取压缩后的官方 .m4s 分片，避免整轨 Base64 PCM 传输。 */
export async function fetchBilibiliAudioRangeChunk(
    url: string,
    range: BilibiliAudioRangeRequest,
    signal: AbortSignal,
    fetchFn: typeof fetch,
    maxBytes: number = DEFAULT_BILIBILI_RANGE_MAX_BYTES,
): Promise<BilibiliAudioRangeChunk> {
    const validUrl = normalizeOfficialBilibiliAudioUrl(url);
    if (!validUrl) throw new Error('无效的 B 站官方音频地址');
    if (!Number.isSafeInteger(range.start) || range.start < 0
        || (range.end !== undefined && (!Number.isSafeInteger(range.end) || range.end < range.start))) {
        throw new Error('无效的 B 站音轨字节范围');
    }
    const rangeHeader = `bytes=${range.start}-${range.end === undefined ? '' : range.end}`;
    const media = await fetchFn(validUrl, {
        signal,
        redirect: 'error',
        credentials: 'omit',
        referrer: 'https://www.bilibili.com/',
        headers: {Range: rangeHeader},
    });
    const totalBytes = parseContentRangeTotal(media.headers.get('content-range'));
    const bytes = await readBoundedMediaResponse(media, maxBytes, signal);
    return {bytes, ...(totalBytes !== undefined ? {totalBytes} : {}), status: media.status};
}

export async function readBilibiliAudio(part: string, video: HTMLMediaElement, signal: AbortSignal, ports: BilibiliAudioPorts): Promise<Float32Array> {
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal.throwIfAborted(); signal.addEventListener('abort', abort, {once: true});
    const timeout = setTimeout(() => controller.abort(new Error('B 站音轨读取超时，请重试')), 90_000);
    try {
        const descriptor = await resolveDescriptorWithSignal(part, video, controller.signal, ports);
        const audioCandidates = descriptor.candidateUrls;
        let encoded!: Uint8Array<ArrayBuffer>;
        for (let index = 0; index < audioCandidates.length; index += 1) {
            try {
                const media = await ports.fetch(audioCandidates[index], {
                    signal: controller.signal,
                    redirect: 'error',
                    credentials: 'omit',
                    referrer: 'https://www.bilibili.com/',
                });
                encoded = await readBoundedMediaResponse(media, 48 * 1024 * 1024, controller.signal);
                break;
            } catch (error) {
                if (controller.signal.aborted || index === audioCandidates.length - 1) throw error;
            }
        }
        controller.signal.throwIfAborted();
        const audioBuffer = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
        const work = ports.decode(audioBuffer);
        const decoded = await new Promise<AudioBuffer>((resolve, reject) => {
            const cancel = () => {
                clearTimeout(decodeTimeout);
                reject(controller.signal.reason);
            };
            const decodeTimeout = setTimeout(() => {
                controller.signal.removeEventListener('abort', cancel);
                reject(new Error('B 站音轨解码超时，请重试'));
            }, BILIBILI_DECODE_TIMEOUT_MS);
            controller.signal.addEventListener('abort', cancel, {once: true});
            void work.then(resolve, reject).finally(() => {
                clearTimeout(decodeTimeout);
                controller.signal.removeEventListener('abort', cancel);
            });
        });
        controller.signal.throwIfAborted();
        if (decoded.duration <= 0 || decoded.duration > MAX_BILIBILI_AUDIO_SECONDS || Math.abs(decoded.duration - video.duration) > 2) {
            throw new Error('音轨与当前视频时长不匹配');
        }
        if (decoded.numberOfChannels < 1 || decoded.numberOfChannels > 2) throw new Error('当前音轨不是单声道或立体声');
        const channels = Array.from({length: decoded.numberOfChannels}, (_, index) => decoded.getChannelData(index));
        if (channels.length === 1 && decoded.sampleRate === VIDEO_AI_SAMPLE_RATE) return channels[0];
        return resampleToWhisperAudio(channels, decoded.sampleRate);
    } finally {
        clearTimeout(timeout); signal.removeEventListener('abort', abort);
    }
}
