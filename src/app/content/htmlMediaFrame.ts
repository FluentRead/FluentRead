/**
 * @file src/app/content/htmlMediaFrame.ts
 * 文件职责：在指定嵌入式视频平台（Coursera、Vimeo）的子 frame 中按需装配字幕运行时，普通网页的默认嵌入视频不再自动挂载图标。
 * 主要内容：严格采用平台白名单，仅对 Coursera 与 Vimeo 子 frame 放行并跳过顶层与普通网页 iframe；遵循权威配置、frame 站点禁用和页面生命周期，发现媒体后加载字幕运行时，异步加载完成时再次检查所有权，暂停或失效后拒绝迟到挂载。
 * 模块边界：不读取跨域父 frame、不注入 MAIN-world 桥、不启动全文翻译或申请额外权限；实际媒体、模型和 UI 生命周期仍归 video-subtitle。
 */
import type {ContentScriptContext} from 'wxt/utils/content-script-context';
import {ensureSharedUiPortsRegistered} from '@/src/app/ui/registerUiPorts';
import {config, configReady, subscribeConfig} from '@/src/services/config/store';
import {prepareUiLanguageBundleForBoot} from '@/src/platform/i18n/uiLanguageBundles';
import {isExtensionDisabledOnSite} from '@/src/features/site-rules/domain';
import {mountWhenHtmlMediaPresent} from '@/src/features/video-subtitle/content/htmlMedia';
import {getCaptionPlatform} from '@/src/features/video-subtitle/content/platforms';
import {VIDEO_SUBTITLE_FRAME_STARTED_KEY} from '@/src/features/video-subtitle/frameProtocol';
import {installContentPageLifecycle, waitForContentDocument} from './pageLifecycle';

export async function startHtmlMediaFrameApp(ctx: ContentScriptContext): Promise<void> {
    const platform = getCaptionPlatform(window.location);
    const frameState = window as unknown as Record<string, unknown>;
    if (window.top === window || ctx.isInvalid || frameState[VIDEO_SUBTITLE_FRAME_STARTED_KEY] === true || !/^https?:$/.test(window.location.protocol)
        || (platform !== 'coursera' && platform !== 'vimeo')) return;
    ensureSharedUiPortsRegistered();
    frameState[VIDEO_SUBTITLE_FRAME_STARTED_KEY] = true;
    const lifetime = new AbortController();
    let disposed = false;
    let stop: (() => void) | undefined;
    let unsubscribe: (() => void) | undefined;
    const unmount = () => {const previous = stop; stop = undefined; previous?.();};
    const cleanup = () => {disposed = true; delete frameState[VIDEO_SUBTITLE_FRAME_STARTED_KEY]; unmount(); unsubscribe?.(); unsubscribe = undefined; lifetime.abort();};
    const lifecycle = installContentPageLifecycle(window, lifetime.signal, {suspend: unmount, resume: () => reconcile(), dispose: cleanup}, ctx, document);
    const reconcile = () => {
        if (disposed || ctx.isInvalid || lifecycle.isSuspended() || !config.on || !config.videoTranslationEnabled
            || isExtensionDisabledOnSite(window.location.href, config.disabledExtensionDomains)
            || Boolean(document.referrer && isExtensionDisabledOnSite(document.referrer, config.disabledExtensionDomains))) {unmount(); return;}
        if (stop) return;
        stop = mountWhenHtmlMediaPresent(() => {
            let current = true;
            let dispose: (() => void) | undefined;
            void import('@/src/features/video-subtitle/public').then(module => {
                if (current && !disposed && !ctx.isInvalid) dispose = module.mountVideoSubtitleTranslation();
            }).catch(error => {if (current) console.warn('[FluentRead] HTML 媒体字幕加载失败', error);});
            return () => {current = false; dispose?.();};
        });
    };
    try {
        await configReady;
        if (disposed || ctx.isInvalid) {cleanup(); return;}
        await prepareUiLanguageBundleForBoot(config.uiLanguage);
        if (disposed || ctx.isInvalid) {cleanup(); return;}
        if (document.readyState === 'loading' && !await waitForContentDocument(document, lifetime.signal)) {cleanup(); return;}
        if (disposed || ctx.isInvalid) {cleanup(); return;}
        unsubscribe = subscribeConfig(reconcile);
        reconcile();
    } catch (error) {
        cleanup();
        throw error;
    }
}
