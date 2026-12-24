/**
 * @file src/app/content/syncedSubframeRuntime.ts
 * 文件职责：为受限正文子 frame（QQ 邮箱、网易邮箱、Disqus 评论、Kaggle 笔记本与 Hugging Face Spaces）提供统一的顶层桥接与子文档同步运行时。
 * 主要内容：提供 installSyncedTopFrameBridge 与 startSyncedSubframeApp，集中编排顶层无凭据会话快照、同方案切换、子文档后台认证同步、页面生命周期暂停恢复、字体与双语逐句高亮同步、快捷键/悬停/快捷翻译挂载以及路由切换重置。
 * 模块边界：本模块只负责顶层与子 frame 之间的组合根编排，具体 URL 判定、消息常量和可选划词 UI 端口由各专用入口注入；不直接实现翻译引擎或业务存储。
 */
import type {ContentScriptContext} from 'wxt/utils/content-script-context';
import {installContentPageLifecycle} from './pageLifecycle';
import {config, configReady, subscribeConfig} from '@/src/services/config/store';
import {prepareUiLanguageBundleForBoot} from '@/src/platform/i18n/uiLanguageBundles';
import {addRuntimeMessageListener} from '@/src/platform/browser/runtimeMessages';
import {constants} from '@/src/core/config/constants';
import {isExtensionDisabledOnSite} from '@/src/features/site-rules/domain';
import {createFrameSessionController} from '@/src/features/full-page-translation/content/frameSession';
import {
    autoTranslateEnglishPage,
    cancelPendingHoverTranslation,
    createPageTranslationDisplayModeSync,
    getFullPageTranslationFrameState,
    handleTranslation,
    invalidateFullPageTranslationSessionCache,
    noteBilingualHostGesture,
    resetFullPageTranslationRouteState,
    restoreOriginalContent,
    type PageTranslationInvocation,
} from '@/src/features/full-page-translation/public';
import {cancelAllTranslations} from '@/src/services/translation/client';
import {resetPageTranslationContextCache} from '@/src/services/translation/context';
import {getCenterPoint} from '@/src/shared/geometry/touch';
import {mountHoverTranslationContentFeature} from '@/src/features/hover-translation/public';
import {createContentHotkeyRuntime} from './hotkeyRuntime';
import {mountConfiguredQuickTranslation} from './quickTranslationRuntime';
import {installPageStyles} from './pageStyles';
import {syncBilingualSentenceHighlight} from './bilingualSentenceHighlight';
import {applyCoreTranslationPreferences, createContentSiteAdaptationRuntime} from './siteAdaptationRuntime';
import {officialSiteRuleUpdatesEnabled, readOfficialSiteRuleRelease} from '@/src/services/site-adaptation/officialClient';
import {createHoverTranslationConfigSubscription} from './hoverTranslationConfig';
import {createPageTranslationFontRuntime} from './pageTranslationFont';

export interface SyncedFrameMessageTypes {
    readonly changed: string;
    readonly command: string;
    readonly refresh: string;
    readonly request: string;
}

export interface SyncedTopFrameBridgeOptions {
    readonly messages: Pick<SyncedFrameMessageTypes, 'changed' | 'command'>;
    readonly isEnabled: () => boolean;
    readonly signal: AbortSignal;
    readonly readBrowserDefaultFont?: () => boolean;
    /** 当前顶层地址是否允许接受命令并报告启用。 */
    readonly isTargetRoute: () => boolean;
    /** 是否只在目标路由内广播 changed 事件（用于 SPA 宽匹配场景，如 Hugging Face）。 */
    readonly notifyOnlyOnTargetRoute?: boolean;
    /** 在顶层注册额外的路由监听（如 SPA 导航或网易邮箱 hashchange）。 */
    readonly bindRouteEvents?: (notify: () => void, signal: AbortSignal) => void;
}

/** 顶层只响应来自扩展后台的可信查询/切换命令，并通过事件提醒子 frame 读取真实会话。 */
export function installSyncedTopFrameBridge(
    options: SyncedTopFrameBridgeOptions,
): (invocation?: PageTranslationInvocation) => void {
    const {messages, isEnabled, signal, readBrowserDefaultFont, isTargetRoute, notifyOnlyOnTargetRoute, bindRouteEvents} = options;
    const available = () => isEnabled() && isTargetRoute();
    const notify = () => {
        if (notifyOnlyOnTargetRoute && !isTargetRoute()) return;
        try { void browser.runtime.sendMessage({type: messages.changed}).catch(() => undefined); }
        catch { /* 扩展更新使 runtime 同步失效时，文档恢复仍须完成。 */ }
    };
    const toggle = (invocation?: PageTranslationInvocation) => {
        if (!available()) return;
        const current = getFullPageTranslationFrameState();
        const snapshot = current.translationConfig;
        const sameProfile = invocation && snapshot && Object.entries(invocation).every(([key, value]) =>
            value === (key === 'fullPageMode' ? current.fullPageMode : key === 'scope' ? current.scope : snapshot[key as keyof typeof snapshot]));
        const stop = current.sessionId !== null && (!invocation || sameProfile);
        restoreOriginalContent();
        if (!stop) autoTranslateEnglishPage(invocation);
    };
    const listener = (message: any, sender: any, respond: (value: unknown) => void): boolean => {
        if (message?.type !== messages.command || sender?.id !== browser.runtime.id) return false;
        if (message.action !== 'state' && message.action !== 'toggle') return false;
        if (notifyOnlyOnTargetRoute && !isTargetRoute()) return false;
        if (message.action === 'toggle') toggle(message.invocation);
        respond({
            ...getFullPageTranslationFrameState(),
            enabled: available(),
            ...(readBrowserDefaultFont ? {browserDefaultFont: readBrowserDefaultFont()} : {}),
        });
        return true;
    };
    const removeMessageListener = addRuntimeMessageListener(browser.runtime, listener);
    signal.addEventListener('abort', removeMessageListener, {once: true});
    document.addEventListener('fluentread-translation-started', notify, {signal});
    document.addEventListener('fluentread-translation-ended', notify, {signal});
    document.addEventListener('fluentread-page-translation-font-changed', notify, {signal});
    bindRouteEvents?.(notify, signal);
    notify();
    return toggle;
}

export interface SyncedSubframeAppOptions {
    readonly ctx: ContentScriptContext;
    readonly messages: Pick<SyncedFrameMessageTypes, 'refresh' | 'request'>;
    readonly siteHref: () => string;
    readonly isReadableFrame?: () => boolean;
    readonly selectionAvailable?: boolean;
    readonly refreshWhenDisabled?: boolean;
    readonly onAvailabilityChange?: (
        available: boolean,
        activation: AbortController | null,
        isAuthorizedEnabled: () => boolean,
    ) => void;
}

/** 受限子 frame 经后台核验后挂载翻译样式、手势与会话同步，并在配置、路由和生命周期变化时收口清理。 */
export async function startSyncedSubframeApp(options: SyncedSubframeAppOptions): Promise<void> {
    const {
        ctx,
        messages,
        siteHref,
        isReadableFrame,
        selectionAvailable = false,
        refreshWhenDisabled = false,
        onAvailabilityChange,
    } = options;
    let disposed = false;
    const lifetime = new AbortController();
    let lifecycleController: ReturnType<typeof createFrameSessionController> | undefined;
    let cleanup = () => { disposed = true; lifetime.abort(); };
    const pageLifecycle = installContentPageLifecycle(window, lifetime.signal, {
        suspend: () => lifecycleController?.suspend(),
        resume: () => { void lifecycleController?.refresh(); },
        dispose: () => cleanup(),
    }, ctx, document);
    const officialSiteRulesPromise = officialSiteRuleUpdatesEnabled ? readOfficialSiteRuleRelease() : Promise.resolve(null);
    await configReady;
    if (ctx.isInvalid || disposed) { cleanup(); return; }
    await prepareUiLanguageBundleForBoot(config.uiLanguage);
    const officialSiteRules = await officialSiteRulesPromise;
    if (ctx.isInvalid || disposed) { cleanup(); return; }

    let activation: AbortController | null = null;
    let toggleGeneration = 0;
    let observedRevision: number | undefined;
    let observedSessionId: number | null = null;
    let removeStyles: (() => void) | null = null;
    let authorized = false;
    const ensurePageStyles = (): void => {
        if (typeof document.dispatchEvent !== 'function') return;
        const EventCtor = document.defaultView?.Event ?? Event;
        document.dispatchEvent(new EventCtor('fluentread-ensure-page-styles'));
    };
    const pageTranslationFont = createPageTranslationFontRuntime({document});
    const enabled = () => !disposed && !pageLifecycle.isSuspended() && config.on !== false
        && (!isReadableFrame || isReadableFrame())
        && !isExtensionDisabledOnSite(siteHref(), config.disabledExtensionDomains);
    const isAuthorizedEnabled = () => authorized && enabled();
    const refreshAfterToggle = () => {
        const currentActivation = activation;
        const currentGeneration = toggleGeneration;
        return controller.refresh().catch(() => {
            if (activation === currentActivation && toggleGeneration === currentGeneration && isAuthorizedEnabled()) {
                controller.suspend();
            }
        });
    };
    const toggle = (invocation?: PageTranslationInvocation) => {
        if (!isAuthorizedEnabled()) return;
        const requestActivation = activation;
        const requestGeneration = ++toggleGeneration;
        const requestRevision = observedRevision;
        const requestSessionId = observedSessionId;
        const onFailure = () => {
            if (!isAuthorizedEnabled()) return;
            if (requestActivation === activation && requestGeneration === toggleGeneration &&
                requestRevision === observedRevision && requestSessionId === observedSessionId) {
                controller.suspend();
            }
            void refreshAfterToggle();
        };
        try {
            void browser.runtime.sendMessage({
                type: messages.request,
                action: 'toggle',
                ...(invocation ? {invocation} : {}),
            }).then(refreshAfterToggle, onFailure);
        } catch { onFailure(); }
    };
    const hotkeys = createContentHotkeyRuntime(() => !isAuthorizedEnabled(), {
        toggleFullPage: toggle,
        selectionAvailable,
    });
    const restore = () => { cancelPendingHoverTranslation(); restoreOriginalContent(); cancelAllTranslations(); };
    const setAvailable = (available: boolean) => {
        authorized = available;
        if (!available) {
            pageTranslationFont.reset();
            activation?.abort(); activation = null;
            onAvailabilityChange?.(false, null, isAuthorizedEnabled);
            removeStyles?.(); removeStyles = null;
            syncBilingualSentenceHighlight(document, false);
            return;
        }
        pageTranslationFont.set(config.browserDefaultTranslationFont === true);
        if (activation) {
            onAvailabilityChange?.(true, activation, isAuthorizedEnabled);
            return;
        }
        activation = new AbortController();
        removeStyles = installPageStyles(ctx, {lazy: true});
        if (config.bilingualSentenceHighlightEnabled === true) ensurePageStyles();
        syncBilingualSentenceHighlight(
            document,
            config.bilingualSentenceHighlightEnabled === true,
            config.bilingualSentenceHighlightStyle,
            config.bilingualSentenceHighlightAppearance,
        );
        const resetHover = mountHoverTranslationContentFeature({
            config, constants, document, window, navigator, getCenterPoint,
            subscribeConfig: createHoverTranslationConfigSubscription(config, subscribeConfig, cancelPendingHoverTranslation),
            isSiteDisabled: () => !isAuthorizedEnabled(),
            handleTranslation: (...args) => { ensurePageStyles(); return handleTranslation(...args); }, noteBilingualHostGesture, cancelPendingHoverTranslation,
            ...hotkeys.selectionShortcutPorts,
        }, activation.signal);
        const resetFull = hotkeys.installFloatingBallHotkey(activation.signal);
        onAvailabilityChange?.(true, activation, isAuthorizedEnabled);
        mountConfiguredQuickTranslation(
            config,
            hotkeys,
            () => !isAuthorizedEnabled(),
            activation.signal,
            () => { ensurePageStyles(); resetHover(); resetFull(); },
            toggle,
            subscribeConfig,
        );
    };
    const controller = createFrameSessionController({
        readState: () => browser.runtime.sendMessage({type: messages.request, action: 'state'}),
        isEnabled: enabled,
        setAvailable,
        restore,
        syncState: state => {
            observedRevision = state.revision;
            observedSessionId = state.sessionId;
        },
        start: (state) => {
            ensurePageStyles();
            return autoTranslateEnglishPage({
                service: state.translationConfig!.service,
                model: state.translationConfig!.model,
                targetLanguage: state.translationConfig!.targetLanguage,
                displayMode: state.translationConfig!.displayMode,
                profileId: state.translationConfig!.profileId,
                fullPageMode: state.fullPageMode,
                scope: state.scope,
            }, state.translationConfig);
        },
    });
    lifecycleController = controller;
    const listener = (message: any, sender: any): false => {
        if (sender?.id !== browser.runtime.id) return false;
        if (message?.type === messages.refresh && (refreshWhenDisabled || enabled())) void controller.refresh();
        if (message?.type === 'translationCacheCleared') invalidateFullPageTranslationSessionCache();
        return false;
    };
    const siteAdaptation = createContentSiteAdaptationRuntime(
        config.siteAdaptation,
        new URL(siteHref()),
        () => controller.suspend(),
        officialSiteRules,
    );
    let currentRouteHref = window.location.href;
    let currentSiteHref = siteHref();
    document.addEventListener('fluentread-route-change', () => {
        const nextRouteHref = window.location.href;
        const nextSiteHref = siteHref();
        if (nextRouteHref === currentRouteHref && nextSiteHref === currentSiteHref) return;
        currentRouteHref = nextRouteHref;
        currentSiteHref = nextSiteHref;
        resetPageTranslationContextCache();
        resetFullPageTranslationRouteState();
        if (siteAdaptation.routeChanged(new URL(nextSiteHref)) && enabled()) void controller.refresh();
    }, {signal: lifetime.signal});
    const removeMessageListener = addRuntimeMessageListener(browser.runtime, listener);
    applyCoreTranslationPreferences(config);
    const unsubscribe = subscribeConfig(createPageTranslationDisplayModeSync(config, () => {
        applyCoreTranslationPreferences(config);
        siteAdaptation.update(config.siteAdaptation, new URL(siteHref()));
        const highlightEnabled = isAuthorizedEnabled() && config.bilingualSentenceHighlightEnabled === true;
        if (highlightEnabled) ensurePageStyles();
        syncBilingualSentenceHighlight(
            document,
            highlightEnabled,
            config.bilingualSentenceHighlightStyle,
            config.bilingualSentenceHighlightAppearance,
        );
        if (isAuthorizedEnabled()) pageTranslationFont.set(config.browserDefaultTranslationFont === true);
        if (!enabled()) controller.suspend();
        else void controller.refresh();
    }));
    cleanup = () => {
        disposed = true; lifetime.abort(); controller.dispose(); unsubscribe();
        pageTranslationFont.dispose();
        removeMessageListener();
    };
    if (enabled()) await controller.refresh();
}
