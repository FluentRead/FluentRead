/**
 * @file src/app/content/runtime.ts
 * 文件职责：作为内容脚本应用的顶层 composition root，协调配置就绪、站点规则、公共样式、主世界桥、功能注册表、快捷键和消息监听生命周期。
 * 主要内容：通过既有配置订阅即时重排网页双语与仅译文工件，不重发翻译请求；按全局配置同步当前文档的译文字体，刷新与路由变化保留选择，停用、挂起和销毁只撤销文档样式，恢复时重新应用；装配学习材料继续阅读的来源校验、定位与自动位置更新生命周期；先排除原始 XML 文档与失效扩展上下文，再安装内联 page.css 并按 capability 和配置挂载页面功能；配置变更时更新页面私有网站名单索引，按已提交地址检查自动翻译与站点禁用，锚点跳转保留请求，协调停用、往返缓存暂停恢复与销毁。
 * 模块边界：本文件只负责依赖装配和页面激活所有权，不实现具体翻译算法、组件内部状态、provider 请求或配置存储；这些职责分别属于 features、services 与 platform。
 */
import {createLearningContentFeatures, isLazyWritingAssistantMounted, mountLazyWritingAssistant, unmountLazyWritingAssistant} from './learningFeatures';
import {createReaderContentFeatures} from './readerFeatures';
import {createCommandPaletteContentFeature} from './commandPaletteFeature';
import type {ContentScriptContext} from 'wxt/utils/content-script-context';
import {createShadowRootUi} from 'wxt/utils/content-script-ui/shadow-root';
import {constants} from '@/src/core/config/constants';
import {shouldSkipAutoTranslationForExcludedPageLanguage} from '@/src/core/language/pagePrimaryLanguage';
import {createSiteRuleMatcher} from '@/src/features/site-rules/domain';
import {config, configReady, subscribeConfig} from '@/src/services/config/store';
import {ensureUiLanguageBundle, prepareUiLanguageBundleForBoot} from '@/src/platform/i18n/uiLanguageBundles';
import {cancelAllTranslations} from '@/src/services/translation/client';
import {resetPageTranslationContextCache} from '@/src/services/translation/context';
import {clearLegacyPageTranslationCache} from '@/src/services/translation/legacyPageCache';
import {getCenterPoint} from '@/src/shared/geometry/touch';
import {isRawXmlContentDocument} from '@/src/shared/dom/documentType';
import {createContentFeatureRegistry, type ContentFeatureRegistry} from './featureRegistry';
import {createContentHotkeyRuntime} from './hotkeyRuntime';
import {resolveHoverTargetEvent} from './triggerArbitration';
import {createContentRuntimeMessageHandler, type ContentRuntimeMessageHandler} from './messageRuntime';
import {autoTranslateEnglishPage, cancelPendingHoverTranslation, createInputTranslationContentFeature, handleTranslation, inputBoxTranslationConfigKey, installWholePageTranslateHotkey, isFloatingBallAllowedOnPage, isFullPageTranslationActive, mountSelectionTranslator, noteBilingualHostGesture, mountHoverTranslationContentFeature, mountParagraphCopyContentFeature, mountSectionTranslationContentFeature, translateSelectionFromRange, restoreOriginalContent, resetFullPageTranslationRouteState, resetWholePageBarState, createPageTranslationDisplayModeSync} from './features';
import {isYouTubeEmbedPage} from '@/src/features/video-subtitle/content/youtubeEmbedUrl';
import {getCaptionPlatform} from '@/src/features/video-subtitle/content/platforms';
import {mountConfiguredQuickTranslation} from './quickTranslationRuntime';
import {installPageStyles} from './pageStyles';
import {isQqMailLegacyTopUrl} from '@/src/features/full-page-translation/qqMailFrames';
import {isNeteaseMailTopUrl} from '@/src/features/full-page-translation/neteaseMailFrames';
import {shouldInstallEmbeddedTopFrameBridge} from '@/src/features/full-page-translation/embeddedFrames';
import type {PageTranslationInvocation} from '@/src/features/full-page-translation/public';
import {browserCapabilities, type BrowserCapabilities} from '@/src/platform/browser/capabilities';
import {setMainWorldBridgesEnabled} from './mainWorldBridgeLifecycle';
import {createContentPageAvailabilityRuntime, reconcileCurrentContentPage, createContentRouteChangeHandler, type ContentPageAvailabilityRuntime} from './pageAvailability';
import {installContentPageLifecycle, waitForContentDocument} from './pageLifecycle';
import {installSafariRouteWatcher} from './safariRouteWatcher';
import {syncBilingualSentenceHighlight} from './bilingualSentenceHighlight';
import {applyCoreTranslationPreferences, createContentSiteAdaptationRuntime} from './siteAdaptationRuntime';
import {officialSiteRuleUpdatesEnabled, readOfficialSiteRuleRelease} from '@/src/services/site-adaptation/officialClient';
import {createOptionalContentFeatureRuntime, type OptionalContentFeatureRuntime} from './optionalFeatures';
import {createPageInformationHighlightRuntime} from './informationHighlight';
import {createHoverTranslationConfigSubscription} from './hoverTranslationConfig';
import {createPageTranslationFontRuntime} from './pageTranslationFont';
import {consumeArxivPaperReading, isPaperReadingPage, mountPaperReading, waitForPaperReadingDom} from './paperReading';
import {translate} from '@/src/core/i18n';
import {mountWritingShortcut} from '@/src/features/writing-assistant/shortcutRuntime';
export async function startContentApp(ctx: ContentScriptContext,
    capabilities: BrowserCapabilities = browserCapabilities, onMessageHandler?: (handler: ContentRuntimeMessageHandler) => void): Promise<void> {
    if (isRawXmlContentDocument(document) || ctx.isInvalid) return;
    const pageEventController = new AbortController();
    let cleanedUp = false;
    let pageAvailability: ContentPageAvailabilityRuntime | null = null;
    let cleanup = (): void => { cleanedUp = true; pageEventController.abort(); };
    const pageLifecycle = installContentPageLifecycle(window, pageEventController.signal, {
        suspend: () => { void pageAvailability?.reconcile(); },
        resume: () => { void pageAvailability?.reconcile(); },
        dispose: () => cleanup(),
    }, ctx, document, capabilities.browser !== 'userscript');
    const officialSiteRulesPromise = officialSiteRuleUpdatesEnabled ? readOfficialSiteRuleRelease() : Promise.resolve(null);
    await configReady;
    if (ctx.isInvalid || cleanedUp || (document.readyState === 'loading' && !await waitForContentDocument(document, pageEventController.signal))) { cleanup(); return; }
    const paperDom = import.meta.env.BROWSER === 'userscript' ? undefined
        : waitForPaperReadingDom(document, window.location.href, pageEventController.signal);
    if (paperDom && (!await paperDom || ctx.isInvalid || cleanedUp)) { cleanup(); return; }
    const officialSiteRules = await officialSiteRulesPromise;
    if (ctx.isInvalid || cleanedUp) { cleanup(); return; }
    const siteAdaptation = createContentSiteAdaptationRuntime(config.siteAdaptation, new URL(window.location.href), undefined, officialSiteRules);
    applyCoreTranslationPreferences(config); clearLegacyPageTranslationCache();
    const siteRules = createSiteRuleMatcher(config);
    let currentPageSiteDisabled = siteRules.isExtensionDisabled(window.location.href);
    let paperReadingRequested = import.meta.env.BROWSER !== 'userscript' && config.on && !currentPageSiteDisabled
        && consumeArxivPaperReading(window, document);
    let unsubscribeContentConfig: (() => void) | null = null;
    const runtimeMessages = browser.runtime.onMessage;
    let featureController: AbortController | null = null, paperReadingController: AbortController | null = null;
    let optionalContentFeatures: OptionalContentFeatureRuntime | null = null;
    let activePageFeatureRegistry: ContentFeatureRegistry | null = null;
    let removePageStyles: (() => void) | null = null, syncWritingShortcut: (() => void) | null = null;
    let inputBoxConfigGeneration = 0;
    let previousInputBoxConfigKey = inputBoxTranslationConfigKey(config);
    const ensurePageStyles = (): void => { document.dispatchEvent(new (document.defaultView?.Event ?? Event)('fluentread-ensure-page-styles')); };
    const pageTranslationFont = import.meta.env.BROWSER === 'userscript' ? undefined : createPageTranslationFontRuntime({document, onChange: () => document.dispatchEvent(new Event('fluentread-page-translation-font-changed'))});
    const translateHighlightedRange = (range: Range): void => {
        if (translateSelectionFromRange(range)) return;
        if (config.disableSelectionTranslator === true || config.selectionTranslatorMode === 'disabled') return;
        void Promise.resolve(mountSelectionTranslator(ctx)).then(() => {
            if (isPageRuntimeEnabled() && range.startContainer.isConnected) translateSelectionFromRange(range);
        }).catch(() => undefined);
    };
    const informationHighlight = import.meta.env.BROWSER === 'userscript' ? undefined : createPageInformationHighlightRuntime({
        document, config,
        shouldAutoEnable: (href = window.location.href) => siteRules.shouldAutoEnableInformationHighlight(href),
        canToggle: () => !currentPageSiteDisabled && !pageLifecycle.isSuspended(), translateRange: translateHighlightedRange,
    });
    const hotkeys = createContentHotkeyRuntime(() => currentPageSiteDisabled);
    const inputTranslationFeature = createInputTranslationContentFeature({
        context: ctx, config, document, isSiteDisabled: () => currentPageSiteDisabled,
        readConfigGeneration: () => inputBoxConfigGeneration, sendMessage: (message) => browser.runtime.sendMessage(message),
        createUi: createShadowRootUi, logger: console,
    });
    let hasReportedSiteDisabled = false;
    const syncSiteDisabledReport = (): void => {
        if (!currentPageSiteDisabled && !hasReportedSiteDisabled) return;
        hasReportedSiteDisabled = currentPageSiteDisabled;
        try { void Promise.resolve(browser.runtime.sendMessage({type: 'siteExtensionDisabledState', isDisabled: currentPageSiteDisabled})).catch(() => undefined); } catch { /* 站点状态广播不能阻断失效后的页面清理。 */ }
    };
    const isPageRuntimeEnabled = (): boolean => !cleanedUp && !ctx.isInvalid && !pageLifecycle.isSuspended() && !currentPageSiteDisabled && config.on !== false;
    let mailFullPageToggle: ((invocation?: PageTranslationInvocation) => void) | undefined;
    if (import.meta.env.BROWSER !== 'userscript' && capabilities.browser !== 'userscript') {
        const href = window.location.href, isQq = isQqMailLegacyTopUrl(href), isNetease = !isQq && isNeteaseMailTopUrl(href);
        if (isQq || isNetease) {
            let loadedToggle: ((invocation?: PageTranslationInvocation) => void) | undefined;
            const ready = import('./qqMailFrameRuntime').then(m => { if (!cleanedUp && !pageEventController.signal.aborted) loadedToggle = (isQq ? m.installQqMailTopFrameBridge : m.installNeteaseMailTopFrameBridge)(isPageRuntimeEnabled, pageEventController.signal, () => pageTranslationFont?.read() === true); }).catch(() => undefined);
            mailFullPageToggle = inv => { if (loadedToggle) loadedToggle(inv); else void ready.then(() => loadedToggle?.(inv)); };
        }
        if (window.top === window && shouldInstallEmbeddedTopFrameBridge(href)) {
            void import('./embeddedFrameRuntime').then(m => { if (!cleanedUp && !pageEventController.signal.aborted) m.installEmbeddedTopFrameBridge(isPageRuntimeEnabled, pageEventController.signal, () => pageTranslationFont?.read() === true); }).catch(() => undefined);
        }
    }
    const disposePaperReading = (): void => { paperReadingController?.abort(); paperReadingController = null; };
    const syncPaperReading = (href: string): void => {
        if (import.meta.env.BROWSER === 'userscript') return;
        disposePaperReading();
        if (isPaperReadingPage(href)) ensurePageStyles();
        const routeController = new AbortController(); paperReadingController = routeController;
        const signal = routeController.signal, startBilingual = () => { ensurePageStyles(); autoTranslateEnglishPage({displayMode: 'bilingual', fullPageMode: 'viewport', scope: 'content'}); };
        mountPaperReading(document, href, signal, {
            bilingualLabel: translate('document.paperReading.bilingual', config.uiLanguage), pdfLabel: translate('document.paperReading.pdf', config.uiLanguage),
            uiLanguage: config.uiLanguage, startBilingual,
            openPdf: async url => (await browser.runtime.sendMessage({type: 'openPaperPdf', url}))?.status === 'success',
            onPdfOpenFailed: () => { void import('@/src/features/page-notice/public').then(m => { if (!signal.aborted) m.showPageNotice(translate('document.paperReading.openFailed', config.uiLanguage), 'error', {key: 'paper-reading', signal}); }).catch(() => undefined); },
        });
        if (paperReadingRequested) { paperReadingRequested = false; startBilingual(); }
    };
    const disposePageFeatures = (): void => {
        if (import.meta.env.BROWSER !== 'userscript') pageTranslationFont?.reset(); hotkeys.triggerArbitrator?.reset(); disposePaperReading(); featureController?.abort(); featureController = null;
        optionalContentFeatures?.dispose(); optionalContentFeatures = null;
        restoreOriginalContent(); cancelAllTranslations();
        activePageFeatureRegistry?.unmountAll(); activePageFeatureRegistry = null;
        pageAvailability?.disposeVideoSubtitlePage(); removePageStyles?.(); removePageStyles = null; syncWritingShortcut = null;
        syncBilingualSentenceHighlight(document, false);
    };
    let uiLanguageRequested = false, routeChangeHandler: ReturnType<typeof createContentRouteChangeHandler> | undefined;
    const activatePageFeatures = async (): Promise<void> => {
        if (!isPageRuntimeEnabled() || featureController) return;
        routeChangeHandler?.resync();
        const isPaperPage = import.meta.env.BROWSER !== 'userscript' && isPaperReadingPage(window.location.href);
        const needsUiLanguage = isPaperPage || (config.disableFloatingBall !== true && isFloatingBallAllowedOnPage());
        removePageStyles = installPageStyles(ctx, {lazy: true});
        if (isPaperPage || config.bilingualSentenceHighlightEnabled === true || config.vocabularyReencounterEnabled === true || isFullPageTranslationActive()) ensurePageStyles();
        pageTranslationFont?.set(config.browserDefaultTranslationFont === true);
        syncBilingualSentenceHighlight(document, config.bilingualSentenceHighlightEnabled === true, config.bilingualSentenceHighlightStyle, config.bilingualSentenceHighlightAppearance);
        const activationController = new AbortController(); featureController = activationController;
        const isActivationCurrent = () => isPageRuntimeEnabled() && featureController === activationController && !activationController.signal.aborted;
        if (needsUiLanguage) { uiLanguageRequested = true; void prepareUiLanguageBundleForBoot(config.uiLanguage).then(loaded => { if (loaded && isPaperPage && isActivationCurrent()) syncPaperReading(window.location.href); }).catch(() => undefined); }
        syncPaperReading(window.location.href);
        optionalContentFeatures = createOptionalContentFeatureRuntime({activationSignal: activationController.signal, config, isSiteDisabled: () => currentPageSiteDisabled, inputTranslationFeature, mountParagraphCopyContentFeature, mountSectionTranslationContentFeature});
        optionalContentFeatures.sync();
        const resetHoverKeyboardGesture = mountHoverTranslationContentFeature({
            config, subscribeConfig: createHoverTranslationConfigSubscription(config, subscribeConfig, cancelPendingHoverTranslation),
            constants, document, window, navigator, isSiteDisabled: () => currentPageSiteDisabled,
            getCenterPoint, handleTranslation: (...args) => { if (hotkeys.triggerArbitrator && !hotkeys.triggerArbitrator.tryClaim('hover', {document, event: resolveHoverTargetEvent(document, args[0], args[1])})) return; ensurePageStyles(); return handleTranslation(...args); }, noteBilingualHostGesture, cancelPendingHoverTranslation,
            ...hotkeys.selectionShortcutPorts,
        }, activationController.signal);
        const resetFullPageKeyboardGesture = hotkeys.installFloatingBallHotkey(activationController.signal);
        if (import.meta.env.BROWSER !== 'userscript') {
            installWholePageTranslateHotkey(activationController.signal, {
                isSiteDisabled: () => currentPageSiteDisabled,
                shouldReserveSelectionShortcut: hotkeys.selectionShortcutPorts.shouldReserveSelectionShortcut,
                onTriggered: () => { ensurePageStyles(); hotkeys.triggerArbitrator?.noteFired('full-page'); resetHoverKeyboardGesture(); resetFullPageKeyboardGesture(); },
            });
        }
        mountConfiguredQuickTranslation(config, hotkeys, () => currentPageSiteDisabled, activationController.signal,
            () => { ensurePageStyles(); hotkeys.triggerArbitrator?.noteFired('quick'); resetHoverKeyboardGesture(); resetFullPageKeyboardGesture(); }, mailFullPageToggle, subscribeConfig);
        if (import.meta.env.BROWSER !== 'userscript' && capabilities.browser !== 'userscript') syncWritingShortcut = mountWritingShortcut(activationController.signal, {isSiteDisabled: () => currentPageSiteDisabled, mount: () => mountLazyWritingAssistant(ctx), unmount: unmountLazyWritingAssistant, isMounted: isLazyWritingAssistantMounted});
        activePageFeatureRegistry = createContentFeatureRegistry([
            ...createLearningContentFeatures(ctx, config, capabilities),
            ...createReaderContentFeatures(ctx, config, informationHighlight),
            ...(import.meta.env.BROWSER === 'userscript' ? [] : [informationHighlight!.feature, createCommandPaletteContentFeature(ctx, config, capabilities, informationHighlight)]),
        ], {capabilities, onError: (featureId, phase, error) => { console.error(`[FluentRead] 内容功能 ${featureId} ${phase} 失败:`, error); }});
        await activePageFeatureRegistry.mountEnabled({ctx, signal: activationController.signal, isCurrent: isActivationCurrent});
    };
    const isEnabledCaptionPlatform = (loc: Pick<Location, 'hostname' | 'pathname'>): boolean => {
        const platform = getCaptionPlatform(loc);
        return platform !== null && (platform !== 'bilibili' || config.videoBilibiliEnabled === true);
    };
    const isDedicatedVideoPage = (loc: Pick<Location, 'hostname' | 'pathname'>): boolean => {
        const host = loc?.hostname ?? '', path = loc?.pathname ?? '';
        return Boolean(host) && (isYouTubeEmbedPage({hostname: host, pathname: path})
            || (/(^|\.)youtube\.com$/i.test(host) && (path === '/watch' || path.startsWith('/shorts/') || /^\/live\/[\w-]{11}\/?$/u.test(path)))
            || /(^|\.)x\.com$|(^|\.)twitter\.com$/i.test(host) || isEnabledCaptionPlatform({hostname: host, pathname: path}));
    };
    const mountLazyVideoSubtitle = (): (() => void) => {
        if (import.meta.env.BROWSER === 'userscript' || !isDedicatedVideoPage(window.location)) return () => undefined;
        let active = true, dispose: (() => void) | undefined;
        void import('@/src/features/video-subtitle/public').then(mod => { if (active && isPageRuntimeEnabled()) dispose = mod.mountVideoSubtitleTranslation(); })
            .catch(error => { if (active) console.warn('[FluentRead] 视频字幕运行时加载失败', error); });
        return () => { active = false; dispose?.(); };
    };
    pageAvailability = createContentPageAvailabilityRuntime({
        isEnabled: isPageRuntimeEnabled, isPageFeaturesActive: () => featureController !== null,
        isVideoPage: () => import.meta.env.BROWSER !== 'userscript' && isDedicatedVideoPage(window.location),
        shouldAutomaticallyTranslate: () => siteRules.shouldAutoTranslate(window.location.href)
            && !shouldSkipAutoTranslationForExcludedPageLanguage(document, config.excludedLanguages),
        getPageIdentity: () => window.location.href, isFullPageTranslationActive,
        setMainWorldBridgesEnabled: (enabled) => setMainWorldBridgesEnabled(document, enabled),
        activatePageFeatures, disposePageFeatures, mountVideoSubtitle: mountLazyVideoSubtitle, autoTranslate: () => { ensurePageStyles(); autoTranslateEnglishPage({automatic: true}); },
    });
    const applySiteDisabledState = async (disabled: boolean): Promise<void> => {
        if (cleanedUp) return;
        currentPageSiteDisabled = disabled; syncSiteDisabledReport(); await pageAvailability!.reconcile();
    };
    document.addEventListener('fluentread-route-change', routeChangeHandler = createContentRouteChangeHandler({
        getHref: () => window.location.href,
        routeChanged: href => { disposePaperReading(); informationHighlight?.routeChanged(href); siteAdaptation.routeChanged(new URL(href)); },
        resetTranslationRoute: () => { resetPageTranslationContextCache(); resetFullPageTranslationRouteState(); if (import.meta.env.BROWSER !== 'userscript') resetWholePageBarState(config.to); },
        siteDisabled: href => siteRules.isExtensionDisabled(href),
        currentSiteDisabled: () => currentPageSiteDisabled,
        applySiteDisabledState, pageAvailability,
        reconcileFeatures: () => { if (featureController) syncPaperReading(window.location.href); void activePageFeatureRegistry?.reconcileEnabled(); },
    }), {signal: pageEventController.signal});
    if (import.meta.env.BROWSER !== 'userscript' && capabilities.browser === 'safari') installSafariRouteWatcher(window, document, pageEventController.signal);
    const runtimeMessageListener: ContentRuntimeMessageHandler = createContentRuntimeMessageHandler(ctx, {
        ...(import.meta.env.BROWSER === 'userscript' ? {} : {pageTranslationFont}), isSiteDisabled: () => currentPageSiteDisabled, updateSiteDisabled: applySiteDisabledState,
        isPageSuspended: pageLifecycle.isSuspended, reconcileFeatures: () => activePageFeatureRegistry?.reconcileEnabled(), ...(import.meta.env.BROWSER === 'userscript' ? {reconcileUserscriptPage: () => reconcileCurrentContentPage(
            () => pageAvailability!.reconcile(), () => activePageFeatureRegistry, () => !cleanedUp && !ctx.isInvalid && !pageLifecycle.isSuspended() && !currentPageSiteDisabled, () => config.on)} : {informationHighlight}),
    }, capabilities);
    cleanup = (): void => {
        if (cleanedUp) return;
        cleanedUp = true;
        pageEventController.abort();
        setMainWorldBridgesEnabled(document, false);
        // 扩展重载后 browser.runtime 可能已被撤销；使用注册时的事件端口，
        // 即使旧端口拒绝注销，也必须继续恢复宿主页面和释放配置订阅。
        try { runtimeMessages.removeListener(runtimeMessageListener); } catch { /* 失效上下文的监听由浏览器释放，页面清理仍由本运行时负责。 */ }
        disposePageFeatures(); if (import.meta.env.BROWSER !== 'userscript') pageTranslationFont?.dispose();
        unsubscribeContentConfig?.(); unsubscribeContentConfig = null;
    };
    runtimeMessages.addListener(runtimeMessageListener); onMessageHandler?.(runtimeMessageListener);
    syncSiteDisabledReport();
    unsubscribeContentConfig = subscribeConfig(createPageTranslationDisplayModeSync(config, (nextConfig) => {
        siteRules.update(nextConfig);
        if (uiLanguageRequested) void ensureUiLanguageBundle(nextConfig.uiLanguage); applyCoreTranslationPreferences(nextConfig);
        siteAdaptation.update(nextConfig.siteAdaptation, new URL(window.location.href));
        informationHighlight?.updatePreferences(nextConfig.informationHighlight, window.location.href);
        const highlightEnabled = isPageRuntimeEnabled() && nextConfig.bilingualSentenceHighlightEnabled === true;
        if (highlightEnabled || (isPageRuntimeEnabled() && nextConfig.vocabularyReencounterEnabled === true)) ensurePageStyles();
        syncBilingualSentenceHighlight(document, highlightEnabled, nextConfig.bilingualSentenceHighlightStyle, nextConfig.bilingualSentenceHighlightAppearance);
        const nextInputBoxConfigKey = inputBoxTranslationConfigKey(nextConfig);
        if (nextInputBoxConfigKey !== previousInputBoxConfigKey) {
            previousInputBoxConfigKey = nextInputBoxConfigKey;
            inputBoxConfigGeneration += 1;
            inputTranslationFeature.invalidate();
        }
        optionalContentFeatures?.sync(); syncWritingShortcut?.();
        const nextSiteDisabled = siteRules.isExtensionDisabled(window.location.href);
        if (nextSiteDisabled !== currentPageSiteDisabled) { void applySiteDisabledState(nextSiteDisabled); return; }
        // 总开关是 content 生命周期的权威边界；配置历史/导入/其他上下文同步
        // 不依赖 popup/options 的易丢广播，也必须完整恢复 DOM 和释放所有 feature。
        if (pageAvailability!.needsLifecycleReconcile()) { void pageAvailability!.reconcile(); return; }
        if (!isPageRuntimeEnabled()) return;
        pageTranslationFont?.set(nextConfig.browserDefaultTranslationFont === true);
        void activePageFeatureRegistry?.reconcileEnabled();
        pageAvailability!.syncVideoSubtitlePage();
        // 关闭“始终翻译”不撤销当前会话；同页同值回声不会再次启动。
        pageAvailability!.refreshAutoTranslation();
    }));
    // 先订阅再跨越首次 activation，避免初始化期间的总开关或站点规则写入永久漏同步。
    await pageAvailability.reconcile();
}
