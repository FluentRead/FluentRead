/**
 * @file src/app/offscreen/ttsPlayback.ts
 * 文件职责：管理 Offscreen 中划词 TTS 的单播放所有权，确保新旧请求、暂停/继续、调速、停止、结束、错误和 Blob URL 释放按精确 route 隔离。
 * 主要内容：解析路由、可选倍速及音频输入，为每次播放预分词并绑定独立回调与可选 object URL；支持播放、暂停、继续、实时调速、停止和按秒跳转，按真实媒体时钟发送跟读进度与时长，启动失败只由 PLAY 响应返回，已开始播放的终态通过通知回传；释放时清理计时器。
 * 模块边界：播放器不合成语音、不发送后台请求，也不决定默认 voice/rate；音频构造和状态传输由依赖注入，网络 TTS 与跨上下文路由属于 selection-translation feature。
 */
import {
    parseSelectionTtsRoute,
    sameSelectionTtsRoute,
    type SelectionTtsPlaybackRequest,
    type SelectionTtsPlaybackState,
} from '@/src/features/selection-translation/protocol';
import {
    audioSpeechProgress,
    parseSpeechCues,
    parseSpeechPlaybackPosition,
    seekSpeechTime,
    speechTextTokens,
    weightedAudioSpeechProgress,
    type SpeechCue,
    type SpeechPlaybackPosition,
    type SpeechProgress,
    type SpeechTextToken,
} from '@/src/core/tts/speechProgress';
import type {
    InferenceBackend,
    ReadAlongControlCommand,
    ReadAlongEnqueueCommand,
    ReadAlongPortEvent,
} from '@/src/core/messaging/offscreen';
import {
    isOffscreenTtsAudioHandle,
    localTtsErrorCode,
    OFFSCREEN_TTS_AUDIO_HANDLE_PREFIX,
    type LocalTtsStreamChunkPacket,
} from '@/src/features/local-tts/protocol';
import type {LocalTtsStreamRequest} from '@/src/features/local-tts/offscreen/tts';

export type {
    SelectionTtsPlaybackRequest,
} from '@/src/features/selection-translation/protocol';
export {isOffscreenTtsAudioHandle, OFFSCREEN_TTS_AUDIO_HANDLE_PREFIX};

export const OFFSCREEN_TTS_HANDLE_MIN_BYTES = 4096;
export const OFFSCREEN_TTS_HANDLE_MAX_ENTRIES = 8;
export const OFFSCREEN_TTS_HANDLE_MAX_BYTES = 16 * 1024 * 1024;
export const OFFSCREEN_TTS_HANDLE_TTL_MS = 5 * 60 * 1000;

interface StoredOffscreenAudioHandle {
    readonly bytes: Uint8Array;
    readonly contentType?: string;
    readonly expiresAt: number;
}

const offscreenAudioHandles = new Map<string, StoredOffscreenAudioHandle>();
let offscreenAudioHandleBytes = 0;
let offscreenAudioHandleCounter = 0;

function deleteOffscreenAudioHandle(id: string, entry: StoredOffscreenAudioHandle): void {
    offscreenAudioHandles.delete(id);
    offscreenAudioHandleBytes = Math.max(0, offscreenAudioHandleBytes - entry.bytes.byteLength);
}

function pruneExpiredOffscreenAudioHandles(now: number): void {
    for (const [id, entry] of offscreenAudioHandles) {
        if (now >= entry.expiresAt) deleteOffscreenAudioHandle(id, entry);
    }
}

export function registerOffscreenTtsAudioHandle(
    audio: ArrayBuffer | Uint8Array,
    contentType?: string,
    now: number = Date.now(),
): string | null {
    const bytes = audio instanceof Uint8Array ? audio : new Uint8Array(audio);
    if (bytes.byteLength < OFFSCREEN_TTS_HANDLE_MIN_BYTES || bytes.byteLength > OFFSCREEN_TTS_HANDLE_MAX_BYTES) {
        return null;
    }
    pruneExpiredOffscreenAudioHandles(now);
    while (
        offscreenAudioHandles.size > 0
        && (offscreenAudioHandles.size >= OFFSCREEN_TTS_HANDLE_MAX_ENTRIES
            || offscreenAudioHandleBytes + bytes.byteLength > OFFSCREEN_TTS_HANDLE_MAX_BYTES)
    ) {
        const oldest = offscreenAudioHandles.entries().next().value!;
        deleteOffscreenAudioHandle(oldest[0], oldest[1]);
    }
    const id = `${now.toString(36)}-${(++offscreenAudioHandleCounter).toString(36)}`;
    offscreenAudioHandles.set(id, {
        bytes,
        ...(contentType === undefined ? {} : {contentType}),
        expiresAt: now + OFFSCREEN_TTS_HANDLE_TTL_MS,
    });
    offscreenAudioHandleBytes += bytes.byteLength;
    return `${OFFSCREEN_TTS_AUDIO_HANDLE_PREFIX}${id}`;
}

export function resolveOffscreenTtsAudioHandle(
    handle: string,
    now: number = Date.now(),
): {bytes: Uint8Array; contentType?: string} | null {
    if (!isOffscreenTtsAudioHandle(handle)) return null;
    const id = handle.slice(OFFSCREEN_TTS_AUDIO_HANDLE_PREFIX.length);
    const entry = offscreenAudioHandles.get(id);
    if (!entry) return null;
    if (now >= entry.expiresAt) {
        deleteOffscreenAudioHandle(id, entry);
        return null;
    }
    offscreenAudioHandles.delete(id);
    offscreenAudioHandles.set(id, entry);
    return {
        bytes: entry.bytes,
        ...(entry.contentType === undefined ? {} : {contentType: entry.contentType}),
    };
}

export function clearOffscreenTtsAudioHandles(): void {
    offscreenAudioHandles.clear();
    offscreenAudioHandleBytes = 0;
}

export interface OffscreenSelectionTtsPlaybackRequest extends SelectionTtsPlaybackRequest {
    readonly audioBytes?: Uint8Array;
}

export interface SelectionTtsStreamChunkInput {
    readonly audioBytes: Uint8Array;
    readonly contentType?: string;
    readonly durationSeconds?: number;
    readonly timings?: SpeechCue[];
}

export interface SelectionTtsStreamPlaybackController {
    appendChunk(chunk: SelectionTtsStreamChunkInput): void;
    finish(): void;
    fail(error?: unknown): void;
}

export interface SelectionAudioPort {
    currentTime?: number;
    readonly duration?: number;
    playbackRate?: number;
    readonly paused?: boolean;
    preload: string;
    src: string;
    onended: ((event: Event) => void) | null;
    onerror: ((event: Event | string) => void) | null;
    pause(): void;
    load(): void;
    play(): Promise<void>;
    removeAttribute(name: string): void;
}

export interface SelectionTtsPlayerDependencies {
    readonly createAudio: () => SelectionAudioPort;
    readonly decodeBase64: (encoded: string) => Uint8Array;
    readonly createObjectUrl: (bytes: Uint8Array, contentType: string) => string;
    readonly revokeObjectUrl: (url: string) => void;
    readonly notify: (
        request: SelectionTtsPlaybackRequest,
        state: SelectionTtsPlaybackState,
        error?: unknown,
    ) => void;
    readonly notifyProgress?: (request: SelectionTtsPlaybackRequest, progress: SpeechProgress, position: SpeechPlaybackPosition) => void;
}

const MAX_RETAINED_PREVIOUS_STREAM_CHUNKS = 2;

interface StreamChunkEntry {
    audio: SelectionAudioPort | null;
    objectUrl: string;
    durationSeconds: number;
}

interface PreparedPlayback {
    readonly request: OffscreenSelectionTtsPlaybackRequest;
    audio: SelectionAudioPort;
    readonly objectUrl: string;
    readonly tokens?: readonly SpeechTextToken[];
    readonly chunks?: StreamChunkEntry[];
    readonly streamTimings?: SpeechCue[];
    readonly onCancel?: () => void;
    cancelCalled?: boolean;
    currentChunkIndex: number;
    rate?: number;
    streamFinished: boolean;
    waitingForChunk: boolean;
    pausedByUser: boolean;
    stateVersion: number;
    timer?: ReturnType<typeof setInterval>;
    lastProgressKey?: string;
}

function parseOptionalString(value: unknown, field: string): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !value.trim()) throw new TypeError(`TTS ${field} 必须是非空字符串`);
    return value;
}

function parseSelectionTtsRate(value: unknown): number {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0.25 || value > 4) {
        throw new TypeError('TTS rate 无效');
    }
    return value;
}

function parseOptionalAudioBytes(value: unknown): Uint8Array | undefined {
    if (value === undefined) return undefined;
    if (!(value instanceof Uint8Array) || value.byteLength === 0) throw new TypeError('TTS audioBytes 必须是非空 Uint8Array');
    return value;
}

export function parseSelectionTtsPlaybackRequest(value: unknown): OffscreenSelectionTtsPlaybackRequest {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError('TTS 播放请求必须是对象');
    }
    const record = value as Record<string, unknown>;
    const route = parseSelectionTtsRoute(record);
    const sourceUrl = parseOptionalString(record.sourceUrl, 'sourceUrl');
    const audioBase64 = parseOptionalString(record.audioBase64, 'audioBase64');
    const audioBytes = parseOptionalAudioBytes(record.audioBytes);
    const sourceCount = Number(Boolean(sourceUrl)) + Number(Boolean(audioBase64)) + Number(Boolean(audioBytes));
    if (sourceCount !== 1) {
        throw new TypeError('TTS 播放请求必须且只能提供一种音频来源');
    }
    return {
        sourceUrl,
        audioBase64,
        ...(audioBytes === undefined ? {} : {audioBytes}),
        ...(record.text === undefined ? {} : {text: parseOptionalString(record.text, 'text'), timings: parseSpeechCues(record.timings)}),
        ...(record.rate === undefined ? {} : {rate: parseSelectionTtsRate(record.rate)}),
        contentType: parseOptionalString(record.contentType, 'contentType'),
        ...route,
    };
}

function parseSelectionTtsStreamRequest(value: unknown): OffscreenSelectionTtsPlaybackRequest {
    const route = parseSelectionTtsRoute(value);
    const record = value as Record<string, unknown>;
    return {
        ...(record.text === undefined ? {} : {text: parseOptionalString(record.text, 'text'), timings: parseSpeechCues(record.timings)}),
        ...(record.rate === undefined ? {} : {rate: parseSelectionTtsRate(record.rate)}),
        contentType: parseOptionalString(record.contentType, 'contentType'),
        ...route,
    };
}

function resolveChunkDuration(entry: StreamChunkEntry): number {
    const duration = entry.audio?.duration;
    return typeof duration === 'number' && Number.isFinite(duration) && duration > 0
        ? duration
        : entry.durationSeconds;
}

/**
 * Offscreen 音频状态机。每一轮播放独占自己的 Audio 与 Blob URL，旧请求的
 * play() 延迟失败不会清理或通知新请求，从根源上避免竞态和 URL 泄漏。
 */
export class SelectionTtsPlayer {
    private active: PreparedPlayback | null = null;

    constructor(private readonly dependencies: SelectionTtsPlayerDependencies) {}

    private releaseAudio(audio: SelectionAudioPort, objectUrl: string): void {
        audio.onended = null;
        audio.onerror = null;
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
        if (objectUrl) this.dependencies.revokeObjectUrl(objectUrl);
    }

    private release(playback: PreparedPlayback): void {
        clearInterval(playback.timer);
        playback.timer = undefined;
        if (playback.onCancel && !playback.cancelCalled) {
            playback.cancelCalled = true;
            playback.onCancel();
        }
        if (playback.chunks) {
            for (const chunk of playback.chunks) {
                if (chunk.audio) this.releaseAudio(chunk.audio, chunk.objectUrl);
            }
            return;
        }
        this.releaseAudio(playback.audio, playback.objectUrl);
    }

    private stopActive(notify: boolean): boolean {
        const active = this.active;
        if (!active) return false;
        this.active = null;
        this.release(active);
        if (notify) this.dependencies.notify(active.request, 'stopped');
        return true;
    }

    private startProgressTimer(playback: PreparedPlayback): void {
        clearInterval(playback.timer);
        playback.timer = undefined;
        if (!playback.request.text || !this.dependencies.notifyProgress) return;
        const tick = () => this.publishProgress(playback);
        playback.timer = setInterval(tick, 100);
        tick();
    }

    stop(value: unknown, notify = true): boolean {
        const route = parseSelectionTtsRoute(value);
        if (!this.active || !sameSelectionTtsRoute(this.active.request, route)) {
            return false;
        }
        return this.stopActive(notify);
    }

    pause(value: unknown): boolean {
        const route = parseSelectionTtsRoute(value);
        const active = this.active;
        if (!active || !sameSelectionTtsRoute(active.request, route)) return false;
        active.stateVersion += 1;
        active.pausedByUser = true;
        clearInterval(active.timer);
        active.timer = undefined;
        active.audio.pause();
        return true;
    }

    async resume(value: unknown): Promise<boolean> {
        const route = parseSelectionTtsRoute(value);
        const active = this.active;
        if (!active || !sameSelectionTtsRoute(active.request, route)) return false;
        active.pausedByUser = false;
        const version = ++active.stateVersion;
        if (active.chunks && active.waitingForChunk) {
            if (active.currentChunkIndex + 1 < active.chunks.length) {
                active.waitingForChunk = false;
                await this.activateStreamChunk(active, active.currentChunkIndex + 1);
                return this.active === active && active.stateVersion === version;
            }
            if (active.streamFinished) {
                this.active = null;
                this.release(active);
                this.dependencies.notify(active.request, 'ended');
                return false;
            }
            // 流式合成仍在等待下一块，仅解除暂停态并等待后续 appendChunk/finish 自动续播或结束，避免重播已播完的末块。
            return true;
        }
        await active.audio.play();
        if (this.active !== active || active.stateVersion !== version || active.audio.paused === true) return false;
        this.startProgressTimer(active);
        return true;
    }

    setRate(value: unknown): boolean {
        const route = parseSelectionTtsRoute(value);
        const rate = parseSelectionTtsRate((value as {rate?: unknown}).rate);
        const active = this.active;
        if (!active || !sameSelectionTtsRoute(active.request, route)) return false;
        active.rate = rate;
        active.audio.playbackRate = rate;
        return true;
    }

    private streamMetrics(playback: PreparedPlayback): {currentTime: number; duration: number} {
        const chunks = playback.chunks;
        if (!chunks) {
            return {currentTime: playback.audio.currentTime ?? NaN, duration: playback.audio.duration ?? NaN};
        }
        let elapsedBefore = 0;
        let totalDuration = 0;
        for (let index = 0; index < chunks.length; index += 1) {
            const chunkDuration = resolveChunkDuration(chunks[index]!);
            if (index < playback.currentChunkIndex) elapsedBefore += chunkDuration;
            totalDuration += chunkDuration;
        }
        const localCurrent = typeof playback.audio.currentTime === 'number' && Number.isFinite(playback.audio.currentTime)
            ? playback.audio.currentTime
            : 0;
        return {currentTime: elapsedBefore + localCurrent, duration: totalDuration};
    }

    private publishProgress(playback: PreparedPlayback): void {
        if (this.active !== playback || !playback.request.text || !this.dependencies.notifyProgress) return;
        const {request} = playback;
        const {currentTime, duration} = this.streamMetrics(playback);
        const position = parseSpeechPlaybackPosition({currentTime, duration});
        const timings = playback.streamTimings ?? request.timings;
        const progress = audioSpeechProgress(request.text!, currentTime, duration, timings, playback.tokens);
        if (!position || !progress) return;
        const key = `${progress.start}:${progress.end}:${Math.round(progress.fraction * 100)}:${position.currentTime.toFixed(2)}:${position.duration.toFixed(2)}`;
        if (playback.lastProgressKey === key) return;
        playback.lastProgressKey = key;
        this.dependencies.notifyProgress(request, progress, position);
    }

    seek(value: unknown): boolean {
        const route = parseSelectionTtsRoute(value);
        const offset = (value as {offsetSeconds?: unknown}).offsetSeconds;
        if (offset !== -5 && offset !== 5) throw new TypeError('TTS 跳转必须为前进或后退 5 秒');
        const active = this.active;
        if (!active || !sameSelectionTtsRoute(active.request, route)) return false;
        const {currentTime, duration} = this.streamMetrics(active);
        const time = seekSpeechTime(currentTime, duration, offset);
        if (time === null) return false;
        if (!active.chunks) {
            active.audio.currentTime = time;
            this.publishProgress(active);
            return true;
        }
        let cursor = 0;
        let targetIndex = active.chunks.length - 1;
        let localTime = 0;
        for (let index = 0; index < active.chunks.length; index += 1) {
            const chunkDuration = resolveChunkDuration(active.chunks[index]!);
            if (time <= cursor + chunkDuration || index === active.chunks.length - 1) {
                targetIndex = index;
                localTime = Math.max(0, Math.min(chunkDuration, time - cursor));
                break;
            }
            cursor += chunkDuration;
        }
        if (!active.chunks[targetIndex]!.audio) {
            targetIndex = active.chunks.findIndex(chunk => chunk.audio !== null);
            localTime = 0;
        }
        if (targetIndex === active.currentChunkIndex) {
            active.audio.currentTime = localTime;
            this.publishProgress(active);
            return true;
        }
        active.audio.onended = null;
        active.audio.onerror = null;
        active.audio.pause();
        active.currentChunkIndex = targetIndex;
        active.waitingForChunk = false;
        this.evictPlayedStreamChunks(active);
        const nextEntry = active.chunks[targetIndex]!;
        const nextAudio = nextEntry.audio!;
        active.audio = nextAudio;
        if (active.rate !== undefined) nextAudio.playbackRate = active.rate;
        nextAudio.currentTime = localTime;
        this.bindStreamChunkEvents(active, targetIndex);
        if (!active.pausedByUser) {
            const version = ++active.stateVersion;
            void nextAudio.play().catch((error) => {
                if (this.active !== active || active.stateVersion !== version || active.pausedByUser) return;
                this.active = null;
                this.release(active);
                this.dependencies.notify(active.request, 'error', error);
            });
        }
        this.publishProgress(active);
        return true;
    }

    private evictPlayedStreamChunks(playback: PreparedPlayback): void {
        const chunks = playback.chunks!;
        const evictBefore = playback.currentChunkIndex - MAX_RETAINED_PREVIOUS_STREAM_CHUNKS;
        for (let index = 0; index < evictBefore; index += 1) {
            const chunk = chunks[index]!;
            if (!chunk.audio) continue;
            chunk.durationSeconds = resolveChunkDuration(chunk);
            const audio = chunk.audio;
            const objectUrl = chunk.objectUrl;
            chunk.audio = null;
            chunk.objectUrl = '';
            this.releaseAudio(audio, objectUrl);
        }
    }

    private bindStreamChunkEvents(playback: PreparedPlayback, index: number): void {
        const entry = playback.chunks![index]!;
        const audio = entry.audio!;
        audio.onended = () => {
            if (this.active !== playback || playback.currentChunkIndex !== index) return;
            entry.durationSeconds = resolveChunkDuration(entry);
            if (index + 1 < playback.chunks!.length) {
                void this.activateStreamChunk(playback, index + 1);
                return;
            }
            if (playback.streamFinished) {
                this.active = null;
                this.release(playback);
                this.dependencies.notify(playback.request, 'ended');
                return;
            }
            playback.waitingForChunk = true;
            clearInterval(playback.timer);
            playback.timer = undefined;
        };
        audio.onerror = () => {
            if (this.active !== playback || playback.currentChunkIndex !== index) return;
            this.active = null;
            this.release(playback);
            this.dependencies.notify(playback.request, 'error', new Error('扩展音频解码或播放失败'));
        };
    }

    private async activateStreamChunk(playback: PreparedPlayback, index: number): Promise<void> {
        const entry = playback.chunks![index]!;
        const audio = entry.audio!;
        playback.currentChunkIndex = index;
        playback.audio = audio;
        if (playback.rate !== undefined) audio.playbackRate = playback.rate;
        this.bindStreamChunkEvents(playback, index);
        this.evictPlayedStreamChunks(playback);
        const version = playback.stateVersion;
        try {
            await audio.play();
            if (this.active === playback && playback.stateVersion === version && audio.paused !== true) {
                this.startProgressTimer(playback);
            }
        } catch (error) {
            if (this.active !== playback) return;
            this.active = null;
            this.release(playback);
            this.dependencies.notify(playback.request, 'error', error);
        }
    }

    private createStreamChunkEntry(chunk: SelectionTtsStreamChunkInput, defaultContentType: string, rate: number | undefined): StreamChunkEntry {
        const audio = this.dependencies.createAudio();
        audio.preload = 'auto';
        const objectUrl = this.dependencies.createObjectUrl(chunk.audioBytes, chunk.contentType ?? defaultContentType);
        audio.src = objectUrl;
        if (rate !== undefined) audio.playbackRate = rate;
        const durationSeconds = chunk.durationSeconds && Number.isFinite(chunk.durationSeconds) && chunk.durationSeconds > 0
            ? chunk.durationSeconds
            : 0;
        return {audio, objectUrl, durationSeconds};
    }

    async playStream(
        value: unknown,
        firstChunk: SelectionTtsStreamChunkInput,
        options?: {readonly onCancel?: () => void},
    ): Promise<SelectionTtsStreamPlaybackController> {
        const request = parseSelectionTtsStreamRequest(value);
        const contentType = request.contentType ?? 'audio/wav';
        const firstEntry = this.createStreamChunkEntry(firstChunk, contentType, request.rate);
        const firstAudio = firstEntry.audio!;

        // 新资源就绪后再停止旧播放，异常输入不打断当前语音。
        this.stopActive(true);
        const tokens = request.text ? speechTextTokens(request.text) : undefined;
        const streamTimings = firstChunk.timings ? [...firstChunk.timings] : [];
        const playback: PreparedPlayback = {
            request,
            audio: firstAudio,
            objectUrl: '',
            tokens,
            chunks: [firstEntry],
            streamTimings,
            onCancel: options?.onCancel,
            currentChunkIndex: 0,
            rate: request.rate,
            streamFinished: false,
            waitingForChunk: false,
            pausedByUser: false,
            stateVersion: 0,
        };
        this.active = playback;
        this.bindStreamChunkEvents(playback, 0);
        // 首块启动失败不发 error 终态，只由 playStream rejected 返回，与 play() 语义一致。
        firstAudio.onerror = null;
        try {
            const version = playback.stateVersion;
            await firstAudio.play();
            if (this.active === playback) {
                this.bindStreamChunkEvents(playback, 0);
                if (playback.stateVersion === version && firstAudio.paused !== true) {
                    this.startProgressTimer(playback);
                }
            }
        } catch (error) {
            if (this.active === playback) {
                this.active = null;
                // 启动失败只交还调用方决定页面回退，不中止后台仍在合成的音频流。
                playback.cancelCalled = true;
                this.release(playback);
            }
            throw error;
        }

        return {
            appendChunk: (chunk) => {
                if (this.active !== playback || playback.streamFinished) return;
                const entry = this.createStreamChunkEntry(chunk, contentType, playback.rate);
                playback.chunks!.push(entry);
                if (chunk.timings?.length) playback.streamTimings!.push(...chunk.timings);
                if (playback.waitingForChunk && !playback.pausedByUser) {
                    playback.waitingForChunk = false;
                    void this.activateStreamChunk(playback, playback.chunks!.length - 1);
                }
            },
            finish: () => {
                if (this.active !== playback || playback.streamFinished) return;
                playback.streamFinished = true;
                if (playback.waitingForChunk && !playback.pausedByUser) {
                    this.active = null;
                    this.release(playback);
                    this.dependencies.notify(request, 'ended');
                }
            },
            fail: (error) => {
                if (this.active !== playback) return;
                this.active = null;
                this.release(playback);
                this.dependencies.notify(request, 'error', error ?? new Error('扩展音频解码或播放失败'));
            },
        };
    }

    dispose(): void {
        this.stopActive(false);
    }

    async play(value: unknown): Promise<void> {
        const request = parseSelectionTtsPlaybackRequest(value);
        const audio = this.dependencies.createAudio();
        audio.preload = 'auto';
        let objectUrl = '';
        try {
            if (request.sourceUrl) {
                audio.src = request.sourceUrl;
            } else if (request.audioBytes) {
                objectUrl = this.dependencies.createObjectUrl(request.audioBytes, request.contentType ?? 'audio/wav');
                audio.src = objectUrl;
            } else {
                const audioRef = request.audioBase64 as string;
                let bytes: Uint8Array;
                let contentType = request.contentType;
                if (isOffscreenTtsAudioHandle(audioRef)) {
                    const resolved = resolveOffscreenTtsAudioHandle(audioRef);
                    if (!resolved) throw new Error('Offscreen 音频句柄已失效');
                    bytes = resolved.bytes;
                    contentType = contentType ?? resolved.contentType;
                } else {
                    bytes = this.dependencies.decodeBase64(audioRef);
                }
                objectUrl = this.dependencies.createObjectUrl(bytes, contentType ?? 'audio/mpeg');
                audio.src = objectUrl;
            }
        } catch (error) {
            if (objectUrl) this.dependencies.revokeObjectUrl(objectUrl);
            throw error;
        }
        if (request.rate !== undefined) audio.playbackRate = request.rate;

        // 步骤 1：新资源完整准备成功后才停止旧播放，非法 payload 不打断用户当前语音。
        this.stopActive(true);
        const tokens = request.text ? speechTextTokens(request.text) : undefined;
        const playback: PreparedPlayback = {
            request,
            audio,
            objectUrl,
            tokens,
            currentChunkIndex: 0,
            rate: request.rate,
            streamFinished: true,
            waitingForChunk: false,
            pausedByUser: false,
            stateVersion: 0,
        };
        this.active = playback;

        // 步骤 2：回调只允许结束创建它的那一轮，过期事件不能污染当前状态。
        audio.onended = () => {
            if (this.active !== playback) return;
            this.active = null;
            this.release(playback);
            this.dependencies.notify(request, 'ended');
        };
        try {
            // 启动失败由 PLAY 的 rejected Promise 返回；后台仍拥有请求并决定页面回退。
            // 在启动成功前不另发 error 终态，否则它会抢先释放所有权、被误判为 STOP。
            const version = playback.stateVersion;
            await audio.play();
            if (this.active === playback) {
                audio.onerror = () => {
                    if (this.active !== playback) return;
                    this.active = null;
                    this.release(playback);
                    this.dependencies.notify(request, 'error', new Error('扩展音频解码或播放失败'));
                };
                if (playback.stateVersion === version && playback.audio.paused !== true) {
                    this.startProgressTimer(playback);
                }
            }
        } catch (error) {
            // 步骤 3：启动失败只走 PLAY 响应；被替换/停止的迟到失败不能释放新资源。
            if (this.active === playback) {
                this.active = null;
                this.release(playback);
            }
            throw error;
        }
    }
}

export function createSelectionTtsPlayer(dependencies: SelectionTtsPlayerDependencies): SelectionTtsPlayer {
    return new SelectionTtsPlayer(dependencies);
}

export const READ_ALONG_PREBUFFER_AHEAD = 2;
export const READ_ALONG_PREBUFFER_BEHIND = 1;
export const READ_ALONG_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
export const READ_ALONG_GAPLESS_LEAD_SECONDS = 0.04;

export interface ReadAlongAudioBufferPort {
    readonly duration: number;
    readonly length: number;
    readonly sampleRate: number;
    copyToChannel(source: Float32Array, channelNumber: number): void;
}

export interface ReadAlongAudioSourceNodePort {
    buffer: ReadAlongAudioBufferPort | null;
    readonly playbackRate: {value: number};
    onended: (() => void) | null;
    connect(destination: unknown): void;
    disconnect(): void;
    start(when?: number): void;
    stop(): void;
}

export interface ReadAlongAudioContextPort {
    readonly currentTime: number;
    readonly state: 'suspended' | 'running' | 'closed';
    readonly destination: unknown;
    createBuffer(channels: number, length: number, sampleRate: number): ReadAlongAudioBufferPort;
    createBufferSource(): ReadAlongAudioSourceNodePort;
    suspend(): Promise<void>;
    resume(): Promise<void>;
    close(): Promise<void>;
}

export interface ReadAlongStreamPlayerDependencies {
    readonly createAudioContext: () => ReadAlongAudioContextPort;
    readonly synthesizeStream: (
        request: LocalTtsStreamRequest,
        onChunk: (packet: LocalTtsStreamChunkPacket) => void,
        signal: AbortSignal,
    ) => Promise<{voice: string; backend?: InferenceBackend; chunks: number}>;
    readonly emitEvent: (event: ReadAlongPortEvent) => void;
    readonly progressIntervalMs?: number;
}

interface ScheduledReadAlongChunk {
    readonly utteranceId: string;
    readonly text: string;
    readonly tokens: readonly SpeechTextToken[];
    readonly cue: SpeechCue;
    readonly phonemes?: string;
    readonly source: ReadAlongAudioSourceNodePort;
    startAt: number;
    readonly duration: number;
    readonly bytes: number;
}

interface CompletedReadAlongChunk {
    readonly utteranceId: string;
    readonly bytes: number;
}

/**
 * Offscreen 连续听读流式播放器：在同线程上下文内消费 Worker 零拷贝移交的 Float32Array PCM，
 * 以 Gapless AudioContext 队列实现无缝跨句衔接，严格执行 Ahead=2 / Behind=1 与 8 MiB 缓冲预算。
 */
export class ReadAlongStreamPlayer {
    private context: ReadAlongAudioContextPort | null = null;
    private sessionId: string | null = null;
    private generation = 0;
    private rate = 1;
    private paused = false;
    private disposed = false;
    private activeAbort: AbortController | null = null;
    private scheduledEndTime = 0;
    private scheduled: ScheduledReadAlongChunk[] = [];
    private behind: CompletedReadAlongChunk[] = [];
    private pendingUtterances = 0;
    private bufferedBytes = 0;
    private lastEndedUtteranceId: string | null = null;
    private progressTimer: ReturnType<typeof setInterval> | undefined;

    constructor(private readonly dependencies: ReadAlongStreamPlayerDependencies) {}

    getBufferedBytes(): number {
        return this.bufferedBytes;
    }

    private ensureContext(): ReadAlongAudioContextPort {
        if (!this.context || this.context.state === 'closed') {
            this.context = this.dependencies.createAudioContext();
        }
        return this.context;
    }

    private stopProgressTimer(): void {
        if (this.progressTimer !== undefined) {
            clearInterval(this.progressTimer);
            this.progressTimer = undefined;
        }
    }

    private startProgressTimer(): void {
        this.stopProgressTimer();
        const interval = this.dependencies.progressIntervalMs ?? 80;
        const tick = () => this.publishProgress();
        this.progressTimer = setInterval(tick, interval);
        tick();
    }

    private publishProgress(): void {
        const ctx = this.context!;
        const now = ctx.currentTime;
        const active = this.scheduled.find(item => now >= item.startAt && now <= item.startAt + item.duration / this.rate)
            ?? this.scheduled[0]!;
        const elapsed = Math.max(0, Math.min(active.duration, (now - active.startAt) * this.rate));
        const cueTime = active.cue.startTime + elapsed;
        const totalDuration = Math.max(active.duration, active.cue.endTime);
        const progress = weightedAudioSpeechProgress(
            active.text,
            cueTime,
            totalDuration,
            [active.cue],
            active.tokens,
            active.phonemes,
        );
        if (!progress) return;
        this.dependencies.emitEvent({
            type: 'READ_ALONG_PROGRESS',
            sessionId: this.sessionId!,
            generation: this.generation,
            utteranceId: active.utteranceId,
            progress,
            currentTime: elapsed,
            duration: active.duration,
        });
    }

    private clearScheduledAudio(): void {
        this.stopProgressTimer();
        for (const item of this.scheduled) {
            item.source.onended = null;
            try { item.source.stop(); } catch { /* 已停止节点无需重复抛错 */ }
            try { item.source.disconnect(); } catch { /* 断开失败不影响清理 */ }
            item.source.buffer = null;
        }
        this.scheduled = [];
        this.behind = [];
        this.bufferedBytes = 0;
        this.scheduledEndTime = 0;
        this.pendingUtterances = 0;
        this.lastEndedUtteranceId = null;
    }

    private resetSession(nextSessionId: string | null, nextGeneration: number): void {
        this.activeAbort?.abort();
        this.activeAbort = null;
        this.clearScheduledAudio();
        this.sessionId = nextSessionId;
        this.generation = nextGeneration;
        this.paused = false;
    }

    private pruneBehind(): void {
        while (this.behind.length > READ_ALONG_PREBUFFER_BEHIND) {
            const evicted = this.behind.shift()!;
            this.bufferedBytes = Math.max(0, this.bufferedBytes - evicted.bytes);
        }
    }

    private createChunkEndedHandler(
        sessionId: string,
        generation: number,
        entry: ScheduledReadAlongChunk,
    ): () => void {
        return () => {
            entry.source.onended = null;
            if (this.disposed || this.sessionId !== sessionId || this.generation !== generation) return;
            this.scheduled = this.scheduled.filter(item => item !== entry);
            try { entry.source.disconnect(); } catch { /* 忽略重复断开 */ }
            entry.source.buffer = null;
            this.behind.push({utteranceId: entry.utteranceId, bytes: entry.bytes});
            this.pruneBehind();
            if (this.scheduled.length === 0) {
                // 音频队列排空后立即停表，避免下一句仍在合成期间 publishProgress 读取空队列抛错。
                this.stopProgressTimer();
                if (this.pendingUtterances === 0) {
                    this.lastEndedUtteranceId = null;
                    this.dependencies.emitEvent({
                        type: 'READ_ALONG_STATE',
                        sessionId,
                        generation,
                        phase: 'ended',
                        activeUtteranceId: entry.utteranceId,
                    });
                } else {
                    this.lastEndedUtteranceId = entry.utteranceId;
                }
            }
        };
    }

    private schedulePcmChunk(
        sessionId: string,
        generation: number,
        text: string,
        tokens: readonly SpeechTextToken[],
        packet: LocalTtsStreamChunkPacket,
    ): boolean {
        if (this.disposed || this.sessionId !== sessionId || this.generation !== generation) return false;
        const chunkBytes = packet.pcm.byteLength;
        while (this.bufferedBytes + chunkBytes > READ_ALONG_MAX_BUFFER_BYTES && this.behind.length > 0) {
            const evicted = this.behind.shift()!;
            this.bufferedBytes = Math.max(0, this.bufferedBytes - evicted.bytes);
        }
        if (this.bufferedBytes + chunkBytes > READ_ALONG_MAX_BUFFER_BYTES) return false;
        const ctx = this.ensureContext();
        if (ctx.state === 'suspended' && !this.paused) {
            void ctx.resume().catch(() => undefined);
        }
        const audioBuffer = ctx.createBuffer(1, packet.pcm.length, packet.samplingRate);
        audioBuffer.copyToChannel(packet.pcm, 0);
        const source = ctx.createBufferSource();
        source.buffer = audioBuffer;
        source.playbackRate.value = this.rate;
        source.connect(ctx.destination);

        const startAt = Math.max(ctx.currentTime + READ_ALONG_GAPLESS_LEAD_SECONDS, this.scheduledEndTime);
        const wallDuration = audioBuffer.duration / this.rate;
        this.scheduledEndTime = startAt + wallDuration;
        this.bufferedBytes += chunkBytes;

        const entry: ScheduledReadAlongChunk = {
            utteranceId: packet.utteranceId,
            text,
            tokens,
            cue: packet.cue,
            phonemes: packet.phonemes,
            source,
            startAt,
            duration: audioBuffer.duration,
            bytes: chunkBytes,
        };
        const wasIdle = this.scheduled.length === 0;
        this.lastEndedUtteranceId = null;
        this.scheduled.push(entry);

        source.onended = this.createChunkEndedHandler(sessionId, generation, entry);

        source.start(startAt);
        if (wasIdle && !this.paused) {
            this.dependencies.emitEvent({
                type: 'READ_ALONG_STATE',
                sessionId,
                generation,
                phase: 'playing',
                activeUtteranceId: packet.utteranceId,
                ...(packet.backend ? {backend: packet.backend} : {}),
            });
            this.startProgressTimer();
        }
        return true;
    }

    async enqueue(command: ReadAlongEnqueueCommand): Promise<{accepted: boolean; bufferedBytes: number}> {
        if (this.disposed) return {accepted: false, bufferedBytes: 0};
        if (this.sessionId === command.sessionId && command.generation < this.generation) {
            return {accepted: false, bufferedBytes: this.bufferedBytes};
        }
        if (this.sessionId !== command.sessionId || command.generation > this.generation) {
            this.resetSession(command.sessionId, command.generation);
            this.activeAbort = new AbortController();
        }
        if (this.pendingUtterances >= READ_ALONG_PREBUFFER_AHEAD || this.bufferedBytes >= READ_ALONG_MAX_BUFFER_BYTES) {
            return {accepted: false, bufferedBytes: this.bufferedBytes};
        }
        if (command.speed !== undefined) this.rate = command.speed;
        const abort = this.activeAbort!;
        const {sessionId, generation, utteranceId, text, language, voice} = command;
        const tokens = speechTextTokens(text);
        this.pendingUtterances += 1;
        if (this.scheduled.length === 0) {
            this.dependencies.emitEvent({
                type: 'READ_ALONG_STATE',
                sessionId,
                generation,
                phase: 'buffering',
                activeUtteranceId: utteranceId,
            });
        }
        try {
            let scheduledChunks = 0;
            let droppedChunks = 0;
            const result = await this.dependencies.synthesizeStream(
                {
                    text,
                    language,
                    preferredVoice: voice,
                    speed: this.rate,
                    generation,
                    utteranceId,
                    immediateFirstChunk: true,
                },
                (packet) => {
                    if (this.schedulePcmChunk(sessionId, generation, text, tokens, packet)) scheduledChunks += 1;
                    else droppedChunks += 1;
                },
                abort.signal,
            );
            if (this.disposed || this.sessionId !== sessionId || this.generation !== generation) {
                return {accepted: false, bufferedBytes: this.bufferedBytes};
            }
            if (droppedChunks > 0) {
                return {accepted: false, bufferedBytes: this.bufferedBytes};
            }
            return {accepted: result.chunks > 0 && scheduledChunks > 0, bufferedBytes: this.bufferedBytes};
        } catch (error) {
            if (!abort.signal.aborted && !this.disposed && this.sessionId === sessionId && this.generation === generation) {
                this.lastEndedUtteranceId = null;
                this.dependencies.emitEvent({
                    type: 'READ_ALONG_STATE',
                    sessionId,
                    generation,
                    phase: 'error',
                    activeUtteranceId: utteranceId,
                    errorCode: localTtsErrorCode(error),
                    error: error instanceof Error ? error.message : String(error),
                });
            }
            return {accepted: false, bufferedBytes: this.bufferedBytes};
        } finally {
            if (this.sessionId === sessionId && this.generation === generation) {
                this.pendingUtterances = Math.max(0, this.pendingUtterances - 1);
                if (this.scheduled.length === 0 && this.pendingUtterances === 0 && !abort.signal.aborted && !this.disposed) {
                    this.stopProgressTimer();
                    if (this.lastEndedUtteranceId !== null) {
                        const endedUtteranceId = this.lastEndedUtteranceId;
                        this.lastEndedUtteranceId = null;
                        this.dependencies.emitEvent({
                            type: 'READ_ALONG_STATE',
                            sessionId,
                            generation,
                            phase: 'ended',
                            activeUtteranceId: endedUtteranceId,
                        });
                    }
                }
            }
        }
    }

    async control(command: ReadAlongControlCommand): Promise<boolean> {
        if (this.disposed || this.sessionId !== command.sessionId) return false;
        if (command.generation !== undefined && command.generation < this.generation) return false;
        const sessionId = this.sessionId;
        const generation = this.generation;
        if (command.action === 'stop') {
            this.resetSession(null, generation + 1);
            this.dependencies.emitEvent({
                type: 'READ_ALONG_STATE',
                sessionId,
                generation,
                phase: 'idle',
            });
            return true;
        }
        if (command.action === 'pause') {
            if (this.paused) return false;
            this.paused = true;
            this.stopProgressTimer();
            if (this.context && this.context.state === 'running') {
                await this.context.suspend();
            }
            this.dependencies.emitEvent({
                type: 'READ_ALONG_STATE',
                sessionId,
                generation,
                phase: 'paused',
                activeUtteranceId: this.scheduled[0]?.utteranceId,
            });
            return true;
        }
        if (command.action === 'resume') {
            if (!this.paused) return false;
            this.paused = false;
            if (this.context && this.context.state === 'suspended') {
                await this.context.resume();
            }
            if (this.scheduled.length > 0) this.startProgressTimer();
            this.dependencies.emitEvent({
                type: 'READ_ALONG_STATE',
                sessionId,
                generation,
                phase: 'playing',
                activeUtteranceId: this.scheduled[0]?.utteranceId,
            });
            return true;
        }
        if (command.rate === undefined) return false;
        const oldRate = this.rate;
        if (command.rate === oldRate) return true;
        this.rate = command.rate;
        const ctx = this.context;
        if (!ctx || this.scheduled.length === 0) return true;
        const now = ctx.currentTime;
        let cursor = now + READ_ALONG_GAPLESS_LEAD_SECONDS;
        const nextScheduled: ScheduledReadAlongChunk[] = [];
        for (let index = 0; index < this.scheduled.length; index += 1) {
            const item = this.scheduled[index]!;
            if (now >= item.startAt) {
                const consumed = Math.min(item.duration, Math.max(0, (now - item.startAt) * oldRate));
                const remaining = Math.max(0, item.duration - consumed);
                item.source.playbackRate.value = this.rate;
                item.startAt = now - consumed / this.rate;
                cursor = Math.max(cursor, now + remaining / this.rate);
                nextScheduled.push(item);
                continue;
            }
            const audioBuffer = item.source.buffer!;
            item.source.onended = null;
            try { item.source.stop(); } catch { /* 已停止节点无需重复抛错 */ }
            try { item.source.disconnect(); } catch { /* 断开失败不影响重排 */ }
            const source = ctx.createBufferSource();
            source.buffer = audioBuffer;
            source.playbackRate.value = this.rate;
            source.connect(ctx.destination);
            const startAt = cursor;
            cursor += item.duration / this.rate;
            const rescheduled: ScheduledReadAlongChunk = {...item, source, startAt};
            source.onended = this.createChunkEndedHandler(sessionId, generation, rescheduled);
            source.start(startAt);
            nextScheduled.push(rescheduled);
        }
        this.scheduled = nextScheduled;
        this.scheduledEndTime = cursor;
        return true;
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.resetSession(null, this.generation + 1);
        const ctx = this.context;
        this.context = null;
        if (ctx && ctx.state !== 'closed') {
            void ctx.close().catch(() => undefined);
        }
    }
}

export function createReadAlongStreamPlayer(dependencies: ReadAlongStreamPlayerDependencies): ReadAlongStreamPlayer {
    return new ReadAlongStreamPlayer(dependencies);
}

export interface ProgressiveLocalTtsPlayerDependencies {
    readonly createAudioContext: () => ReadAlongAudioContextPort;
    readonly onState?: (phase: 'playing' | 'paused' | 'ended' | 'stopped') => void;
    readonly onChunkScheduled?: (cue: SpeechCue, chunkIndex: number) => void;
}

/**
 * 单次划词/本地朗读的 Chunk-1 渐进式 AudioContext 队列播放器：
 * 收到 Kokoro Worker 首块零拷贝 Transferable Float32Array 后立即起播（~200–400ms TTFA），
 * 后续分片无缝追加，支持暂停、恢复、实时调速、停止与完整句段时间保留。
 */
export class ProgressiveLocalTtsPlayer {
    private context: ReadAlongAudioContextPort | null = null;
    private scheduled: Array<{source: ReadAlongAudioSourceNodePort; cue: SpeechCue}> = [];
    private timings: SpeechCue[] = [];
    private scheduledEndTime = 0;
    private rate = 1;
    private paused = false;
    private streamEnded = false;
    private started = false;

    constructor(private readonly dependencies: ProgressiveLocalTtsPlayerDependencies) {}

    private ensureContext(): ReadAlongAudioContextPort {
        if (!this.context || this.context.state === 'closed') {
            this.context = this.dependencies.createAudioContext();
        }
        return this.context;
    }

    startSession(rate = 1): void {
        this.stop(false);
        this.rate = Math.min(4, Math.max(0.25, rate));
        this.paused = false;
        this.streamEnded = false;
        this.started = false;
        this.timings = [];
    }

    enqueueChunk(packet: Pick<LocalTtsStreamChunkPacket, 'pcm' | 'samplingRate' | 'cue' | 'chunkIndex'>): void {
        const ctx = this.ensureContext();
        if (ctx.state === 'suspended' && !this.paused) {
            void ctx.resume().catch(() => undefined);
        }
        const buffer = ctx.createBuffer(1, packet.pcm.length, packet.samplingRate);
        buffer.copyToChannel(packet.pcm, 0);
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.playbackRate.value = this.rate;
        source.connect(ctx.destination);
        const startAt = Math.max(ctx.currentTime + READ_ALONG_GAPLESS_LEAD_SECONDS, this.scheduledEndTime);
        this.scheduledEndTime = startAt + buffer.duration / this.rate;
        const entry = {source, cue: packet.cue};
        this.scheduled.push(entry);
        this.timings.push(packet.cue);
        source.onended = () => {
            source.onended = null;
            this.scheduled = this.scheduled.filter(item => item !== entry);
            try { source.disconnect(); } catch { /* 忽略已断开节点 */ }
            source.buffer = null;
            if (this.scheduled.length === 0 && this.streamEnded) {
                this.started = false;
                this.dependencies.onState?.('ended');
            }
        };
        source.start(startAt);
        this.dependencies.onChunkScheduled?.(packet.cue, packet.chunkIndex);
        if (!this.started && !this.paused) {
            this.started = true;
            this.dependencies.onState?.('playing');
        }
    }

    finish(): void {
        this.streamEnded = true;
        if (this.started && this.scheduled.length === 0) {
            this.started = false;
            this.dependencies.onState?.('ended');
        }
    }

    async pause(): Promise<boolean> {
        if (this.paused || !this.context) return false;
        this.paused = true;
        if (this.context.state === 'running') await this.context.suspend();
        this.dependencies.onState?.('paused');
        return true;
    }

    async resume(): Promise<boolean> {
        if (!this.paused || !this.context) return false;
        this.paused = false;
        if (this.context.state === 'suspended') await this.context.resume();
        this.dependencies.onState?.('playing');
        return true;
    }

    setRate(rate: number): boolean {
        if (!Number.isFinite(rate) || rate < 0.25 || rate > 4) return false;
        this.rate = rate;
        for (const item of this.scheduled) {
            item.source.playbackRate.value = rate;
        }
        return true;
    }

    stop(notify = true): boolean {
        const hadWork = this.scheduled.length > 0 || this.started || this.paused;
        for (const item of this.scheduled) {
            item.source.onended = null;
            try { item.source.stop(); } catch { /* 已停止节点忽略 */ }
            try { item.source.disconnect(); } catch { /* 断开失败忽略 */ }
            item.source.buffer = null;
        }
        this.scheduled = [];
        this.scheduledEndTime = 0;
        this.paused = false;
        this.streamEnded = false;
        this.started = false;
        if (notify && hadWork) this.dependencies.onState?.('stopped');
        return hadWork;
    }

    getTimings(): readonly SpeechCue[] {
        return this.timings;
    }

    isPlaying(): boolean {
        return this.started && !this.paused;
    }

    dispose(): void {
        this.stop(false);
        const ctx = this.context;
        this.context = null;
        if (ctx && ctx.state !== 'closed') {
            void ctx.close().catch(() => undefined);
        }
    }
}
