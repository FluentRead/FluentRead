/**
 * @file src/features/video-subtitle/content/videoSentenceMining.ts
 * 文件职责：为视频双语学习提供一键制卡（Video Sentence Mining）能力，包含视频帧截图（缩放与黑边裁切、跨域污染优雅降级）、可选音频片段采集（DRM/不支持环境自动降级）以及面向生词本/Anki 管线的结构化卡片打包。
 * 主要内容：导出 computeScaledDimensions、detectBlackBarCropRect、captureVideoFrameSnapshot、captureVideoAudioClip、toVocabularyUpsertInput 与 mineVideoSentence。
 * 模块边界：不直接读写持久化存储或弹出 UI；所有 Canvas/MediaRecorder 依赖均可注入，任何跨域或 DRM 限制都以结构化降级结果返回，绝不抛出未捕获异常。
 */
import type {VocabularyUpsertInput} from '@/src/features/vocabulary/public';

export interface CropRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface FrameSnapshotOptions {
    maxWidth?: number;
    maxHeight?: number;
    trimBlackBars?: boolean;
    blackBarThreshold?: number;
    mimeType?: 'image/jpeg' | 'image/webp' | 'image/png';
    quality?: number;
    createCanvas?: () => HTMLCanvasElement;
}

export interface VideoFrameSnapshot {
    dataUrl: string | null;
    width: number;
    height: number;
    tainted: boolean;
    cropped: boolean;
    error?: string;
}

export interface AudioClipOptions {
    maxDurationMs?: number;
    mimeType?: string;
    signal?: AbortSignal;
    setTimeout?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
    clearTimeout?: (id: ReturnType<typeof setTimeout>) => void;
    createMediaRecorder?: (stream: MediaStream, options?: MediaRecorderOptions) => MediaRecorder;
}

export interface VideoAudioClip {
    blob: Blob | null;
    mimeType: string | null;
    durationMs: number;
    unavailableReason?: string;
}

export type MinedVideoPlatform = 'youtube' | 'x' | 'bilibili' | 'web';

export interface VideoSentenceMiningInput {
    video: HTMLMediaElement | null;
    source: string;
    translation: string;
    cueStartMs: number;
    cueEndMs: number;
    padMs?: number;
    videoTitle: string;
    videoUrl?: string;
    platform: MinedVideoPlatform;
    sourceLanguage?: string;
    targetLanguage?: string;
    previousText?: string;
    nextText?: string;
    word?: string;
    definition?: string;
}

export interface VideoSentenceMiningOptions {
    captureScreenshot?: boolean;
    captureAudio?: boolean;
    screenshotOptions?: FrameSnapshotOptions;
    audioOptions?: AudioClipOptions;
    now?: () => number;
}

export interface MinedVideoSentenceCard {
    id: string;
    source: string;
    translation: string;
    cueStartMs: number;
    cueEndMs: number;
    startMs: number;
    endMs: number;
    padMs: number;
    videoTitle: string;
    videoUrl?: string;
    platform: MinedVideoPlatform;
    word?: string;
    definition?: string;
    screenshot: VideoFrameSnapshot | null;
    audioClip: VideoAudioClip | null;
    minedAt: number;
    vocabularyInput: VocabularyUpsertInput;
}

const DEFAULT_MAX_WIDTH = 1280;
const DEFAULT_MAX_HEIGHT = 720;
const DEFAULT_BLACK_BAR_THRESHOLD = 16;
const MAX_BLACK_BAR_AXIS_SAMPLES = 64;
const DEFAULT_MIME_TYPE = 'image/jpeg';
const DEFAULT_QUALITY = 0.86;
const DEFAULT_PAD_MS = 250;
const DEFAULT_MAX_AUDIO_CLIP_MS = 30_000;

/** 按最大宽高约束等比缩小尺寸（不放大），确保结果至少为 1x1。 */
export function computeScaledDimensions(
    sourceWidth: number,
    sourceHeight: number,
    maxWidth = DEFAULT_MAX_WIDTH,
    maxHeight = DEFAULT_MAX_HEIGHT,
): {width: number; height: number} {
    const safeW = Math.max(1, Math.round(sourceWidth));
    const safeH = Math.max(1, Math.round(sourceHeight));
    const widthScale = maxWidth > 0 ? maxWidth / safeW : 1;
    const heightScale = maxHeight > 0 ? maxHeight / safeH : 1;
    const scale = Math.min(1, widthScale, heightScale);
    return {
        width: Math.max(1, Math.round(safeW * scale)),
        height: Math.max(1, Math.round(safeH * scale)),
    };
}

function isPixelContent(pixels: Uint8ClampedArray, offset: number, threshold: number): boolean {
    const alpha = pixels[offset + 3];
    if (alpha === 0) return false;
    const luma = 0.299 * pixels[offset] + 0.587 * pixels[offset + 1] + 0.114 * pixels[offset + 2];
    return luma > threshold;
}

/** 扫描 RGBA 像素四边亮度，计算去除黑边（letterbox / pillarbox）后的内容矩形；高分辨率帧采用自适应步长采样；全黑画面回退整帧。 */
export function detectBlackBarCropRect(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    threshold = DEFAULT_BLACK_BAR_THRESHOLD,
): CropRect {
    if (width <= 0 || height <= 0 || pixels.length < width * height * 4) {
        return {x: 0, y: 0, width: Math.max(0, width), height: Math.max(0, height)};
    }
    const xStride = Math.max(1, Math.floor(width / MAX_BLACK_BAR_AXIS_SAMPLES));
    const yStride = Math.max(1, Math.floor(height / MAX_BLACK_BAR_AXIS_SAMPLES));
    const rowHasContent = (y: number): boolean => {
        const rowStart = y * width * 4;
        for (let x = 0; x < width; x += xStride) {
            if (isPixelContent(pixels, rowStart + x * 4, threshold)) return true;
        }
        return false;
    };
    const colHasContent = (x: number, top: number, bottom: number): boolean => {
        for (let y = top; y <= bottom; y += yStride) {
            if (isPixelContent(pixels, (y * width + x) * 4, threshold)) return true;
        }
        return false;
    };

    let top = 0;
    while (top < height && !rowHasContent(top)) top += 1;
    if (top >= height) return {x: 0, y: 0, width, height};

    let bottom = height - 1;
    while (bottom > top && !rowHasContent(bottom)) bottom -= 1;

    let left = 0;
    while (left < width && !colHasContent(left, top, bottom)) left += 1;

    let right = width - 1;
    while (right > left && !colHasContent(right, top, bottom)) right -= 1;

    return {
        x: left,
        y: top,
        width: right - left + 1,
        height: bottom - top + 1,
    };
}

function createSizedCanvas(
    makeCanvas: () => HTMLCanvasElement,
    width: number,
    height: number,
): {canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D | null} {
    const canvas = makeCanvas();
    canvas.width = width;
    canvas.height = height;
    return {canvas, ctx: canvas.getContext('2d')};
}

/** 截取当前视频帧为数据 URL；支持等比缩放与黑边裁切，并在跨域污染或未就绪时优雅降级不抛错。 */
export function captureVideoFrameSnapshot(
    video: HTMLVideoElement | null,
    options: FrameSnapshotOptions = {},
): VideoFrameSnapshot {
    if (!video || !Number.isFinite(video.videoWidth) || !Number.isFinite(video.videoHeight)
        || video.videoWidth <= 0 || video.videoHeight <= 0) {
        return {dataUrl: null, width: 0, height: 0, tainted: false, cropped: false, error: 'video-not-ready'};
    }

    const {width, height} = computeScaledDimensions(
        video.videoWidth,
        video.videoHeight,
        options.maxWidth ?? DEFAULT_MAX_WIDTH,
        options.maxHeight ?? DEFAULT_MAX_HEIGHT,
    );
    const makeCanvas = options.createCanvas ?? (() => document.createElement('canvas'));
    const {canvas, ctx} = createSizedCanvas(makeCanvas, width, height);
    if (!ctx) {
        return {dataUrl: null, width, height, tainted: false, cropped: false, error: 'canvas-context-unavailable'};
    }

    try {
        ctx.drawImage(video, 0, 0, width, height);
    } catch {
        return {dataUrl: null, width, height, tainted: true, cropped: false, error: 'draw-failed'};
    }

    let outputCanvas = canvas;
    let outputWidth = width;
    let outputHeight = height;
    let cropped = false;

    if (options.trimBlackBars !== false) {
        try {
            const imageData = ctx.getImageData(0, 0, width, height);
            const crop = detectBlackBarCropRect(
                imageData.data,
                width,
                height,
                options.blackBarThreshold ?? DEFAULT_BLACK_BAR_THRESHOLD,
            );
            if (crop.x > 0 || crop.y > 0 || crop.width < width || crop.height < height) {
                const {canvas: croppedCanvas, ctx: croppedCtx} = createSizedCanvas(makeCanvas, crop.width, crop.height);
                if (croppedCtx) {
                    croppedCtx.drawImage(canvas, crop.x, crop.y, crop.width, crop.height, 0, 0, crop.width, crop.height);
                    outputCanvas = croppedCanvas;
                    outputWidth = crop.width;
                    outputHeight = crop.height;
                    cropped = true;
                }
            }
        } catch {
            return {dataUrl: null, width, height, tainted: true, cropped: false, error: 'tainted-canvas'};
        }
    }

    try {
        const dataUrl = outputCanvas.toDataURL(
            options.mimeType ?? DEFAULT_MIME_TYPE,
            options.quality ?? DEFAULT_QUALITY,
        );
        return {dataUrl, width: outputWidth, height: outputHeight, tainted: false, cropped};
    } catch {
        return {dataUrl: null, width: outputWidth, height: outputHeight, tainted: true, cropped, error: 'tainted-canvas'};
    }
}

type CapturableMediaElement = HTMLMediaElement & {
    captureStream?: () => MediaStream;
    mozCaptureStream?: () => MediaStream;
};

/** 尝试通过媒体流录制当前句音频片段；DRM 或不支持 captureStream/MediaRecorder 时优雅降级。 */
export async function captureVideoAudioClip(
    video: HTMLMediaElement | null,
    durationMs: number,
    options: AudioClipOptions = {},
): Promise<VideoAudioClip> {
    if (!video || !Number.isFinite(durationMs) || durationMs <= 0) {
        return {blob: null, mimeType: null, durationMs: 0, unavailableReason: 'invalid-audio-range'};
    }
    const capturable = video as CapturableMediaElement;
    const captureFn = typeof capturable.captureStream === 'function'
        ? () => capturable.captureStream!()
        : typeof capturable.mozCaptureStream === 'function'
            ? () => capturable.mozCaptureStream!()
            : null;
    if (!captureFn) {
        return {blob: null, mimeType: null, durationMs: 0, unavailableReason: 'capture-stream-unsupported'};
    }

    const createRecorder = options.createMediaRecorder
        ?? (typeof MediaRecorder === 'function'
            ? (stream: MediaStream, recorderOptions?: MediaRecorderOptions) => new MediaRecorder(stream, recorderOptions)
            : null);
    if (!createRecorder) {
        return {blob: null, mimeType: null, durationMs: 0, unavailableReason: 'media-recorder-unsupported'};
    }

    let rawStream: MediaStream;
    try {
        rawStream = captureFn();
    } catch {
        return {blob: null, mimeType: null, durationMs: 0, unavailableReason: 'drm-or-capture-blocked'};
    }

    const stopTracks = (tracks: readonly {stop?: () => void}[]) => {
        for (const track of tracks) track.stop?.();
    };
    const stopAllRawTracks = () => stopTracks(rawStream.getTracks?.() ?? rawStream.getAudioTracks());

    const audioTracks = rawStream.getAudioTracks();
    if (audioTracks.length === 0) {
        stopAllRawTracks();
        return {blob: null, mimeType: null, durationMs: 0, unavailableReason: 'no-audio-track'};
    }

    const audioStream = typeof MediaStream === 'function' ? new MediaStream(audioTracks) : rawStream;
    stopTracks(rawStream.getVideoTracks?.() ?? []);
    const maxDurationMs = Math.max(100, options.maxDurationMs ?? DEFAULT_MAX_AUDIO_CLIP_MS);
    const clipDurationMs = Math.min(Math.round(durationMs), maxDurationMs);
    const scheduleTimeout = options.setTimeout ?? ((cb, ms) => setTimeout(cb, ms));
    const cancelTimeout = options.clearTimeout ?? (id => clearTimeout(id));

    let recorder: MediaRecorder;
    try {
        recorder = createRecorder(audioStream, options.mimeType ? {mimeType: options.mimeType} : undefined);
    } catch {
        stopAllRawTracks();
        return {blob: null, mimeType: null, durationMs: 0, unavailableReason: 'recorder-init-failed'};
    }

    return new Promise<VideoAudioClip>((resolve) => {
        const chunks: Blob[] = [];
        let settled = false;
        let timerId: ReturnType<typeof setTimeout> | null = null;

        const finish = (result: VideoAudioClip) => {
            if (settled) return;
            settled = true;
            if (timerId !== null) {
                cancelTimeout(timerId);
                timerId = null;
            }
            options.signal?.removeEventListener('abort', handleAbort);
            recorder.ondataavailable = null;
            recorder.onerror = null;
            recorder.onstop = null;
            stopAllRawTracks();
            resolve(result);
        };

        const stopRecorder = () => {
            if (recorder.state !== 'inactive') {
                try { recorder.stop(); } catch { finish({blob: null, mimeType: null, durationMs: 0, unavailableReason: 'recorder-stop-failed'}); }
            }
        };

        const handleAbort = () => {
            finish({blob: null, mimeType: null, durationMs: 0, unavailableReason: 'aborted'});
            stopRecorder();
        };

        recorder.ondataavailable = (event: BlobEvent) => {
            if (event.data && event.data.size > 0) chunks.push(event.data);
        };
        recorder.onerror = () => {
            finish({blob: null, mimeType: null, durationMs: 0, unavailableReason: 'recorder-error'});
        };
        recorder.onstop = () => {
            const mimeType = recorder.mimeType || options.mimeType || 'audio/webm';
            if (chunks.length === 0) {
                finish({blob: null, mimeType: null, durationMs: 0, unavailableReason: 'empty-audio-clip'});
                return;
            }
            finish({blob: new Blob(chunks, {type: mimeType}), mimeType, durationMs: clipDurationMs});
        };

        if (options.signal?.aborted) {
            finish({blob: null, mimeType: null, durationMs: 0, unavailableReason: 'aborted'});
            return;
        }
        options.signal?.addEventListener('abort', handleAbort, {once: true});

        try {
            recorder.start();
            timerId = scheduleTimeout(stopRecorder, clipDurationMs);
        } catch {
            finish({blob: null, mimeType: null, durationMs: 0, unavailableReason: 'recorder-start-failed'});
        }
    });
}

/** 将挖词卡片转换为 FluentRead 生词本 / Anki 管线可直接消费的 VocabularyUpsertInput。 */
export function toVocabularyUpsertInput(
    card: Pick<MinedVideoSentenceCard, 'source' | 'translation' | 'startMs' | 'endMs' | 'videoTitle' | 'videoUrl' | 'platform' | 'word' | 'definition'>,
    options: {
        sourceLanguage?: string;
        targetLanguage?: string;
        previousText?: string;
        nextText?: string;
    } = {},
): VocabularyUpsertInput {
    const contextParts = [
        options.previousText?.trim().slice(-800),
        card.source.trim(),
        options.nextText?.trim().slice(0, 800),
    ].filter((part): part is string => Boolean(part));

    const noteParts: string[] = [];
    if (card.word?.trim()) {
        noteParts.push(card.definition?.trim() ? `${card.word.trim()}: ${card.definition.trim()}` : card.word.trim());
    } else if (card.definition?.trim()) {
        noteParts.push(card.definition.trim());
    }

    return {
        sourceLanguage: options.sourceLanguage || 'auto',
        targetLanguage: options.targetLanguage || 'zh-Hans',
        term: card.word?.trim() || card.source.trim(),
        kind: card.word?.trim() ? 'expression' : 'sentence',
        translation: card.translation.trim(),
        note: noteParts.join('\n'),
        context: {
            text: contextParts.join('\n'),
            sourceUrl: card.videoUrl,
            pageTitle: card.videoTitle,
            video: {
                platform: card.platform,
                startMs: Math.floor(card.startMs),
                endMs: Math.ceil(card.endMs),
            },
        },
    };
}

/** 一键视频句子挖词：打包双语字幕、带缓冲时间戳、视频元数据、可选帧截图与可选音频片段。 */
export async function mineVideoSentence(
    input: VideoSentenceMiningInput,
    options: VideoSentenceMiningOptions = {},
): Promise<MinedVideoSentenceCard> {
    const now = options.now ?? (() => Date.now());
    const padMs = Math.max(0, Math.round(input.padMs ?? DEFAULT_PAD_MS));
    const cueStartMs = Math.max(0, Math.round(input.cueStartMs));
    const cueEndMs = Math.max(cueStartMs, Math.round(input.cueEndMs));
    const videoDurationMs = input.video && Number.isFinite(input.video.duration) && input.video.duration > 0
        ? Math.round(input.video.duration * 1000)
        : undefined;
    const startMs = Math.max(0, cueStartMs - padMs);
    const paddedEndMs = cueEndMs + padMs;
    const endMs = videoDurationMs !== undefined ? Math.min(videoDurationMs, paddedEndMs) : paddedEndMs;

    const isVideoElement = Boolean(input.video && input.video.tagName === 'VIDEO');
    const screenshot = options.captureScreenshot !== false && isVideoElement
        ? captureVideoFrameSnapshot(input.video as HTMLVideoElement, options.screenshotOptions)
        : null;

    const audioClip = options.captureAudio === true
        ? await captureVideoAudioClip(input.video, Math.max(0, endMs - startMs), options.audioOptions)
        : null;

    const minedAt = now();
    const baseCard = {
        id: `fr-mined-${input.platform}-${startMs}-${endMs}-${minedAt}`,
        source: input.source.trim(),
        translation: input.translation.trim(),
        cueStartMs,
        cueEndMs,
        startMs,
        endMs,
        padMs,
        videoTitle: input.videoTitle.trim(),
        ...(input.videoUrl ? {videoUrl: input.videoUrl} : {}),
        platform: input.platform,
        ...(input.word?.trim() ? {word: input.word.trim()} : {}),
        ...(input.definition?.trim() ? {definition: input.definition.trim()} : {}),
        screenshot,
        audioClip,
        minedAt,
    };

    return {
        ...baseCard,
        vocabularyInput: toVocabularyUpsertInput(baseCard, {
            sourceLanguage: input.sourceLanguage,
            targetLanguage: input.targetLanguage,
            previousText: input.previousText,
            nextText: input.nextText,
        }),
    };
}
