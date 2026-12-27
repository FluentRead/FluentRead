/**
 * @file src/features/video-subtitle/content/platformRuntimeLoader.ts
 * 文件职责：懒加载非 YouTube/X 平台字幕运行时与 B 站本地 AI 适配器，避免主视频入口静态拉入平台与课程分包。
 * 主要内容：自身作为 runtime.ts 的唯一异步分包入口直接引入 platformRuntime，避免嵌套动态导入增加首帧等待；仅在支持扩展 DOM、HTTPS 且具备 OfflineAudioContext 的 B 站页面追加动态加载 bilibiliAiLauncher；在加载完成前支持同步取消与安全卸载。
 * 模块边界：只编排平台入口与 B 站 AI 适配器的卸载资格检查，不直接访问页面字幕 DOM、缓存或翻译请求；具体运行时仍由 platformRuntime.ts 拥有。
 */
import {mountPlatformCaptions} from './platformRuntime';
import type {Config} from '@/src/core/config/model';
import {browserCapabilities} from '@/src/platform/browser/capabilities';
import type {VideoTranslateContextOptions} from '@/src/services/translation/client';
import type {SubtitleExportFormat} from './subtitleExport';
import type {VideoSubtitleCue} from './youtubeSubtitleData';
import type {BilibiliAiSource} from './bilibiliAiSource';
import type {BilibiliAiLauncherPorts} from './bilibiliAiLauncher';

export interface LazyPlatformCaptionPorts {
    platform: string;
    document: Document;
    window: Window;
    config: Config;
    subscribe(listener: (config: Config) => void): () => void;
    translate(text: string, signal: AbortSignal, sourceLanguage?: string, contextOptions?: VideoTranslateContextOptions): Promise<string>;
    translateBatch?(texts: string[], signal: AbortSignal, sourceLanguage?: string, contextOptions?: VideoTranslateContextOptions): Promise<string[]>;
    patch(patch: Partial<Config>): void;
    label(text: string): string;
    download(srt: string, language: string, cues?: readonly VideoSubtitleCue[], format?: SubtitleExportFormat): void;
    iconUrl: string;
    openSettings(): void;
    onError?(error: unknown): void;
}

export interface LazyPlatformLoaderDeps {
    loadPlatformRuntime?: () => Promise<{mountPlatformCaptions: typeof import('./platformRuntime').mountPlatformCaptions}>;
    loadBilibiliAi?: () => Promise<{createConfiguredBilibiliAiSource: (ports: BilibiliAiLauncherPorts) => BilibiliAiSource}>;
    hasExtensionDom?: () => boolean;
    hasOfflineAudioContext?: () => boolean;
}

export function canEnableBilibiliAi(
    platform: string,
    protocol: string,
    hasExtensionDom = browserCapabilities.extensionDom,
    hasOfflineAudioContext = typeof OfflineAudioContext === 'function',
): boolean {
    return platform === 'bilibili' && hasExtensionDom && protocol === 'https:' && hasOfflineAudioContext;
}

/** 异步加载并挂载平台字幕运行时，同时返回可随时取消的同步卸载函数。 */
export function startLazyPlatformCaptions(
    ports: LazyPlatformCaptionPorts,
    deps: LazyPlatformLoaderDeps = {},
): () => void {
    const {platform, onError, ...mountPorts} = ports;
    let cancelled = false;
    let disposePlatform: (() => void) | undefined;
    const enableBilibiliAi = canEnableBilibiliAi(
        platform,
        mountPorts.window.location.protocol,
        deps.hasExtensionDom?.(),
        deps.hasOfflineAudioContext?.(),
    );
    const loadPlatform = deps.loadPlatformRuntime ?? (() => Promise.resolve({mountPlatformCaptions}));
    const loadBilibili = deps.loadBilibiliAi ?? (() => import('./bilibiliAiLauncher'));

    void Promise.all([
        loadPlatform(),
        enableBilibiliAi ? loadBilibili() : Promise.resolve(null),
    ]).then(([runtimeMod, bilibiliMod]) => {
        if (cancelled) return;
        disposePlatform = runtimeMod.mountPlatformCaptions({
            ...mountPorts,
            createBilibiliAi: bilibiliMod
                ? (getVideo, changed) => bilibiliMod.createConfiguredBilibiliAiSource({
                    window: mountPorts.window,
                    config: mountPorts.config,
                    getVideo,
                    changed,
                })
                : undefined,
        });
    }).catch(error => {
        if (!cancelled) onError?.(error);
    });

    return () => {
        cancelled = true;
        const previous = disposePlatform;
        disposePlatform = undefined;
        previous?.();
    };
}
