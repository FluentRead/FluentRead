/**
 * @file src/app/content/embeddedFrameRuntime.ts
 * 文件职责：让 OMG! Ubuntu 评论、Kaggle 笔记本和 Hugging Face Spaces 正文 iframe 跟随所属页面的翻译会话。
 * 主要内容：将受支持嵌入页的顶层桥接与子 frame 装配委托给共享的 syncedSubframeRuntime，支持从 Hugging Face 其他页面软导航进入 Space 并复用统一的字体、样式与会话同步生命周期。
 * 模块边界：不在广告或其他第三方 frame 挂载功能；URL 配对由后台验证，正文候选由共享翻译核心处理。
 */
import type {ContentScriptContext} from 'wxt/utils/content-script-context';
import {
    EMBEDDED_FRAME_CHANGED,
    EMBEDDED_FRAME_COMMAND,
    EMBEDDED_FRAME_REFRESH,
    EMBEDDED_FRAME_REQUEST,
    isSupportedEmbeddedFrameUrl,
    isSupportedEmbeddedTopUrl,
} from '@/src/features/full-page-translation/embeddedFrames';
import {installSyncedTopFrameBridge, startSyncedSubframeApp} from './syncedSubframeRuntime';

const EMBEDDED_MESSAGES = {
    changed: EMBEDDED_FRAME_CHANGED,
    command: EMBEDDED_FRAME_COMMAND,
    refresh: EMBEDDED_FRAME_REFRESH,
    request: EMBEDDED_FRAME_REQUEST,
} as const;

/** 页面事件只提示刷新；frame 必须经后台校验 tab、URL 和 frameId 后读取顶层真实状态。 */
export function installEmbeddedTopFrameBridge(
    isEnabled: () => boolean,
    signal: AbortSignal,
    readBrowserDefaultFont?: () => boolean,
): void {
    // Hugging Face 使用 SPA 导航；先在其顶层注册，再逐次核验当前 Space 路由。
    if (window.top !== window || (!isSupportedEmbeddedTopUrl(window.location.href) &&
        new URL(window.location.href).origin !== 'https://huggingface.co')) return;
    installSyncedTopFrameBridge({
        messages: EMBEDDED_MESSAGES,
        isEnabled,
        signal,
        readBrowserDefaultFont,
        isTargetRoute: () => isSupportedEmbeddedTopUrl(window.location.href),
        notifyOnlyOnTargetRoute: true,
        bindRouteEvents: (notify, routeSignal) => {
            document.addEventListener('fluentread-route-change', notify, {signal: routeSignal});
        },
    });
}

/** 只在专用 content 入口的受限 frame 中安装翻译，不创建悬浮球或顶层菜单。 */
export async function startEmbeddedFrameApp(ctx: ContentScriptContext): Promise<void> {
    if (window.top === window || !isSupportedEmbeddedFrameUrl(window.location.href)) return;
    await startSyncedSubframeApp({
        ctx,
        messages: EMBEDDED_MESSAGES,
        siteHref: () => window.location.href,
    });
}
