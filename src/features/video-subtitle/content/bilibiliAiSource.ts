/**
 * @file src/features/video-subtitle/content/bilibiliAiSource.ts
 * 文件职责：编排 B 站无字幕视频的本地识别会话，复用完整采集器及后台推理协议。
 * 主要内容：仅使用已下载模型；媒体、开关、模型或语言变化时取消旧会话，迟到的自带字幕标记仅停止自动任务，逐窗发布字幕并保留明确重试状态。
 * 模块边界：不持有 DOM 或翻译服务，音轨读取和后台传输由端口注入；不自动下载模型或循环重试。
 */
import type {VideoTranscriptionProvider} from '@/src/core/config/model';
import {NATIVE_QWEN_ASR_MODEL} from '@/src/core/messaging/video';
import {VideoAiFullCaptureController} from './video-ai/fullCapture';
import {VideoAiRequestSession} from './video-ai/requestSession';
import {encodeVideoAiPcm16Base64} from './video-ai/audioWindow';
import {requestDownloadedLocalVideoModels} from './localModelReadiness';
import {sendVideoSubtitleRequest} from './backgroundClient';
import {VideoTranscriptionCacheClient} from './transcriptionCacheClient';
import type {VideoAiSubtitleCacheRequest} from '../transcriptionCache';
import type {VideoLocalTranscriptionModel} from '../transcription';
import type {VideoSubtitleCue} from './youtubeSubtitleData';

export interface BilibiliAiPorts {
    send(message: unknown): Promise<unknown>;
    getVideo(): HTMLVideoElement | null;
    getAudio(video: HTMLMediaElement, signal: AbortSignal): Promise<Float32Array>;
    getModel(): VideoLocalTranscriptionModel;
    getLanguage(): string;
    getProvider(): VideoTranscriptionProvider;
    getNativeBaseUrl(): string;
    changed(): void;
    getCid?(part: string, signal: AbortSignal): Promise<number>;
}

export class BilibiliAiSource {
    cues: VideoSubtitleCue[] = [];
    status: 'idle' | 'checking' | 'running' | 'ready' | 'error' = 'idle';
    error = '';
    progress = 0;
    private key = '';
    private part = '';
    private revision = 0;
    private disposed = false;
    private attempted = false;
    private automatic = false;
    private cidAbort: AbortController | null = null;
    private activeCacheRequest: VideoAiSubtitleCacheRequest | null = null;
    private readonly cache: VideoTranscriptionCacheClient;
    private readonly requests = new VideoAiRequestSession(`bilibili:${crypto.randomUUID()}`);
    private readonly capture: VideoAiFullCaptureController;
    constructor(private readonly ports: BilibiliAiPorts) {
        this.cache = new VideoTranscriptionCacheClient(ports.send);
        const cancel = (session: number, reason: string) => {
            const identity = this.requests.read(session);
            if (identity) void sendVideoSubtitleRequest(ports.send, {type: 'fluentReadCancelLocalVideoTranscription', ...identity, reason})
                .catch(() => undefined);
        };
        this.capture = new VideoAiFullCaptureController({
            getVideo: ports.getVideo, getAudio: ports.getAudio, getModel: ports.getModel,
            isSupported: () => !this.disposed && Boolean(this.key),
            onSessionStart: session => {
                const identity = this.requests.start(session, ports.getProvider() === 'native-qwen' ? NATIVE_QWEN_ASR_MODEL : ports.getModel(), ports.getLanguage(),
                    {provider: ports.getProvider(), nativeBaseUrl: ports.getNativeBaseUrl()});
                if (identity) void sendVideoSubtitleRequest(ports.send, {type: 'fluentReadPrepareLocalVideoModel', ...identity, keepWarm: true})
                    .catch(() => undefined);
            },
            onInvalidate: (_reason, session) => cancel(session, 'cancel'),
            transcribe: async chunk => {
                const identity = this.requests.read(chunk.sessionId);
                if (!identity || this.disposed) return {skipped: true};
                const response = await sendVideoSubtitleRequest(ports.send, {type: 'fluentReadTranscribeLocalVideoAudio', ...identity,
                    audioPcm16Base64: encodeVideoAiPcm16Base64(chunk.pcm)});
                if (!response.success) throw new Error(response.error || '本地识别失败');
                return response;
            },
            onCuesProgress: cues => { this.cues = cues; ports.changed(); },
            onTranscriptionComplete: async (cues, sessionId) => {
                this.cues = cues;
                const cacheRequest = this.activeCacheRequest;
                if (!this.disposed && cacheRequest && cues.length > 0 && sessionId === this.capture.getSessionId()) {
                    await this.cache.set(cacheRequest, cues);
                }
            },
            onError: error => { this.activeCacheRequest = null; this.cues = []; this.status = 'error'; this.error = error.message; ports.changed(); },
            onStateChange: () => ports.changed(),
            onProgress: progress => {
                this.progress = progress.progress;
                if (progress.phase === 'ready') { this.status = 'ready'; cancel(this.capture.getSessionId(), 'complete'); }
                ports.changed();
            },
        });
    }
    private buildCacheRequest(cid: number): VideoAiSubtitleCacheRequest {
        const provider = this.ports.getProvider();
        const model = provider === 'native-qwen' ? NATIVE_QWEN_ASR_MODEL : this.ports.getModel();
        return {
            source: {mediaId: `bilibili:${this.part}:${cid}`},
            model,
            videoSourceLanguage: this.ports.getLanguage(),
            provider,
            ...(provider === 'native-qwen' ? {nativeBaseUrl: this.ports.getNativeBaseUrl()} : {}),
        };
    }
    sync(key: string, part = key): void {
        if (this.disposed || (key === this.key && part === this.part)) return;
        this.reset(); this.key = key; this.part = part;
    }
    async start(automatic = false): Promise<void> {
        if (this.disposed || !this.key || this.status === 'checking' || this.status === 'running' || this.status === 'ready'
            || (automatic && this.attempted)) return;
        this.attempted = true; this.automatic = automatic; this.error = ''; this.status = 'checking';
        const revision = ++this.revision;
        const model = this.ports.getModel();
        let pendingCacheRequest: VideoAiSubtitleCacheRequest | null = null;
        this.ports.changed();
        try {
            if (this.ports.getCid) {
                const controller = new AbortController();
                this.cidAbort = controller;
                try {
                    const cid = await this.ports.getCid(this.part, controller.signal);
                    if (revision !== this.revision || this.disposed) return;
                    if (Number.isSafeInteger(cid) && cid > 0) {
                        pendingCacheRequest = this.buildCacheRequest(cid);
                        const cached = await this.cache.get(pendingCacheRequest);
                        if (revision !== this.revision || this.disposed) return;
                        if (cached && cached.length > 0) {
                            this.activeCacheRequest = pendingCacheRequest;
                            this.cues = cached;
                            this.progress = 1;
                            this.status = 'ready';
                            this.ports.changed();
                            return;
                        }
                    }
                } catch {
                    if (revision !== this.revision || this.disposed) return;
                } finally {
                    if (this.cidAbort === controller) this.cidAbort = null;
                }
            }
            const models = this.ports.getProvider() === 'native-qwen' ? [model] : await requestDownloadedLocalVideoModels(this.ports.send);
            if (revision !== this.revision || this.disposed) return;
            if (!models.includes(model)) throw new Error('请先在视频设置中下载所选本地 AI 模型，再点击生成 AI 字幕');
            this.activeCacheRequest = pendingCacheRequest;
            this.status = 'running';
            this.capture.start();
        } catch (error) {
            if (revision !== this.revision || this.disposed) return;
            this.status = 'error'; this.error = (error as Error).message;
        }
        this.ports.changed();
    }
    stop(): void {
        this.reset(); this.attempted = true; this.ports.changed();
    }
    stopAutomatic(): void {
        if (this.automatic) this.stop();
    }
    private reset(): void {
        ++this.revision;
        this.cidAbort?.abort();
        this.cidAbort = null;
        this.activeCacheRequest = null;
        this.cache.dispose();
        this.capture.cancel();
        this.cues = [];
        this.status = 'idle';
        this.error = '';
        this.progress = 0;
        this.attempted = false;
        this.automatic = false;
    }
    destroy(): void {
        this.disposed = true;
        ++this.revision;
        this.cidAbort?.abort();
        this.cidAbort = null;
        this.activeCacheRequest = null;
        this.cache.dispose();
        this.capture.destroy();
        this.requests.dispose();
        this.cues = [];
    }
}

export function createMemoizedBilibiliCidResolver(
    resolve: (part: string, signal: AbortSignal) => Promise<number>,
): (part: string, signal: AbortSignal) => Promise<number> {
    let resolvedPart = '';
    let resolvedCid = 0;
    return async (part: string, signal: AbortSignal): Promise<number> => {
        if (part && part === resolvedPart && resolvedCid > 0) return resolvedCid;
        const cid = await resolve(part, signal);
        if (part && Number.isSafeInteger(cid) && cid > 0) {
            resolvedPart = part;
            resolvedCid = cid;
        }
        return cid;
    };
}

export function createMemoizedBilibiliAiSource(
    ports: Omit<BilibiliAiPorts, 'getCid' | 'getAudio'> & {
        resolveCid(part: string, signal: AbortSignal): Promise<number>;
        readAudio(video: HTMLMediaElement, signal: AbortSignal, manifest: (part: string, signal: AbortSignal) => Promise<number>): Promise<Float32Array>;
    },
): BilibiliAiSource {
    const getCid = createMemoizedBilibiliCidResolver(ports.resolveCid);
    return new BilibiliAiSource({
        ...ports,
        getCid,
        getAudio: (video, signal) => ports.readAudio(video, signal, getCid),
    });
}
