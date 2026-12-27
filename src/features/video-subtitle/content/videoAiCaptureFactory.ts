/**
 * @file src/features/video-subtitle/content/videoAiCaptureFactory.ts
 * 文件职责：懒加载并组装本地视频 AI 完整音频采集控制器及其直连流式 ASR、时间轴收尾与 PCM16 编码工具。
 * 主要内容：封装 VideoAiFullCaptureController 创建、webStreamAudio 描述符解析、cueTimeline 回放归一化与 PCM16 Base64 编码，使未触发 AI 字幕的页面不静态承担重型采集模块。
 * 模块边界：仅由 runtimeAiController.ts 在缓存命中或用户主动生成 AI 字幕时动态导入，不持有页面 DOM 状态或配置订阅。
 */
import type {VideoAiAudioChunk, VideoAiFullCaptureOptions} from './video-ai/fullCapture';
import {VideoAiFullCaptureController} from './video-ai/fullCapture';
import {encodeVideoAiPcm16Base64} from './video-ai/audioWindow';
import {finalizeVideoAiCuesForPlayback} from './video-ai/cueTimeline';
import {createWebDirectAsrStreamer, resolveWebDirectMediaDescriptor, type ResolveWebDirectMediaOptions} from './video-ai/webStreamAudio';
import type {VideoAiStabilizedCue} from './video-ai/streamingTranscript';
import type {VideoSubtitleCue} from './youtubeSubtitleData';

export interface VideoAiCaptureBundleOptions extends Omit<VideoAiFullCaptureOptions, 'streamDirectAsr'> {
    send: Parameters<typeof createWebDirectAsrStreamer>[0]['send'];
    getRequestIdentity: Parameters<typeof createWebDirectAsrStreamer>[0]['getRequestIdentity'];
    messageTarget: Parameters<typeof createWebDirectAsrStreamer>[0]['messageTarget'];
    resolveXDescriptor?: ResolveWebDirectMediaOptions['resolveXDescriptor'];
}

export interface VideoAiCaptureToolkit {
    controller: VideoAiFullCaptureController;
    encodePcm16Base64: (pcm: VideoAiAudioChunk['pcm']) => string;
    finalizeCuesForPlayback: (cues: readonly VideoAiStabilizedCue[]) => VideoSubtitleCue[];
}

/** 创建按需加载的 AI 字幕采集工具包，供 X 与 HTML 媒体运行时按会话驱动。 */
export function createVideoAiCaptureToolkit(options: VideoAiCaptureBundleOptions): VideoAiCaptureToolkit {
    const {send, getRequestIdentity, messageTarget, resolveXDescriptor, ...controllerOptions} = options;
    const streamDirectAsr = createWebDirectAsrStreamer({
        send,
        getRequestIdentity,
        messageTarget,
        resolveDescriptor: (video, signal) => resolveWebDirectMediaDescriptor(
            video,
            signal,
            resolveXDescriptor ? {resolveXDescriptor} : {},
        ),
    });
    const controller = new VideoAiFullCaptureController({
        ...controllerOptions,
        streamDirectAsr,
    });
    return {
        controller,
        encodePcm16Base64: encodeVideoAiPcm16Base64,
        finalizeCuesForPlayback: cues => finalizeVideoAiCuesForPlayback([...cues]),
    };
}
