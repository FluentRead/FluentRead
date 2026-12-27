/**
 * @file src/features/video-subtitle/content/bilibiliAiLauncher.ts
 * 文件职责：按需构建 B 站本地 AI 字幕音轨适配器，隔离音频解码与清单桥接依赖。
 * 主要内容：复用 B 站分 P 解析、桥接清单读取、音频抓取与 OfflineAudioContext 16 kHz 解码，返回记忆化的 BilibiliAiSource。
 * 模块边界：仅由 platformRuntimeLoader.ts 在启用扩展 DOM 的 HTTPS B 站页面动态加载，不直接修改播放器 DOM 或全局配置。
 */
import type {Config} from '@/src/core/config/model';
import {sendRuntimeMessage} from '@/src/platform/browser/runtimeMessages';
import {createMemoizedBilibiliAiSource, type BilibiliAiSource} from './bilibiliAiSource';
import {readBilibiliAudio} from './bilibiliAudio';
import {requestBilibiliCaptionManifest} from './bilibiliCaptionBridge';
import {getBilibiliPart} from './courseCaptionData';
import {VIDEO_AI_SAMPLE_RATE} from './video-ai/audioWindow';

export interface BilibiliAiLauncherPorts {
    window: Window;
    config: Config;
    getVideo: () => HTMLVideoElement | null;
    changed: () => void;
    fetch?: typeof fetch;
    send?: typeof sendRuntimeMessage;
    decodeAudio?: (audio: ArrayBuffer) => Promise<AudioBuffer>;
}

/** 创建带分 P 隔离与清单记忆化的 B 站本地 AI 字幕源。 */
export function createConfiguredBilibiliAiSource(ports: BilibiliAiLauncherPorts): BilibiliAiSource {
    const {window, config, getVideo, changed} = ports;
    const fetchImpl = ports.fetch ?? ((input, init) => fetch(input, init));
    const sendImpl = ports.send ?? sendRuntimeMessage;
    const decodeImpl = ports.decodeAudio
        ?? ((audio: ArrayBuffer) => new OfflineAudioContext(1, 1, VIDEO_AI_SAMPLE_RATE).decodeAudioData(audio));
    return createMemoizedBilibiliAiSource({
        send: sendImpl,
        getVideo,
        changed,
        getModel: () => config.videoLocalModel,
        getLanguage: () => config.videoSourceLanguage,
        getProvider: () => config.videoTranscriptionProvider,
        getNativeBaseUrl: () => config.videoNativeAsrBaseUrl,
        resolveCid: (part, signal) => requestBilibiliCaptionManifest(window, part, signal),
        readAudio: (video, signal, manifest) => readBilibiliAudio(
            getBilibiliPart(new URL(window.location.href)),
            video,
            signal,
            {fetch: fetchImpl, manifest, decode: decodeImpl},
        ),
    });
}
