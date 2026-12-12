/**
 * @file src/app/background/messageRuntime.ts
 * 文件职责：构建并安装后台消息总运行时，把配置、翻译、OCR、TTS、生词本、扩展面板导航和标签页状态等公开 handler 连接到 browser.runtime。
 * 主要内容：向图片与划词处理注入设置、语言仓库和能力门控，图片邻文由已启用的 AI 上下文开关及当前模型的提示词能力决定，绑定事务页面及术语版本；Safari 为后台 iframe 注册同源接收端，并从可信配置读取网页通知接收者；装配翻译、TTS、下载及文档导航等类型化 router 与生命周期。
 * 模块边界：本文件是 composition root，只决定依赖装配和监听生命周期，不实现各 feature 的业务算法、provider 协议或存储事务；具体实现均来自 features、services、providers 与 platform。
 */
import {getFreeTranslationWeightSnapshot, createProviderTestRuntimeHandlers} from './providerRuntime';
import {createPersonalCorrectionRuntimeHandlers} from './personalCorrectionRuntime';
import {createChatGPTPlanHandler} from './chatgptPlanRuntime';
import {config, configReady} from '@/src/services/config/store';
import {lookupSelectionDictionary, createDictionaryRuntimeHandler} from './dictionaryRuntime';
import {createSelectionPageZoomBrowserPort, createSelectionPageZoomHandler} from '@/src/features/selection-translation/background/pageZoomHandler';
import {createSelectionTtsRuntimeHandlers} from './selectionTtsRuntime';
import {vocabularyBook} from '@/src/features/vocabulary/repository';
import {clearTranslationCache, getTranslationCacheStats, translateWithCache} from '@/src/app/translation/runtime';
import {serializeTranslationError} from '@/src/services/translation/errors';
import {createBackgroundMessageRouter, createBackgroundRuntimeMessageListener, type BackgroundMessageHandler} from '@/src/services/messaging/backgroundRouter';
import {createAreaTranslationRuntime} from './areaRuntime';
import {createTranslationCacheHandlers, createTranslationCacheInvalidationBroadcaster} from './handlers/translationCache';
import {createFullPageTranslationStateHandlers, createQqMailFrameBackgroundHandlers} from './handlers/fullPageTranslationState';
import {createNeteaseMailFrameBackgroundHandlers} from '@/src/features/full-page-translation/background/neteaseMailFrameHandlers';
import {createImageOcrLanguageRepository} from './handlers/imageTranslation';
import {createImageTranslationRuntime} from './imageTranslationRuntime';
import {createInputBoxTranslationHandler} from './handlers/inputTranslation';
import {createLocalInsightsHandlers} from './localInsightsHandlers';
import {createPrivacyActivityHandler} from './handlers/privacyActivity';
import {getPrivacyActivityRepository} from '@/src/platform/storage/privacyActivityRepository';
import {createFreeTranslationWeightsHandler} from './handlers/freeTranslationWeights';
import {createPopupNavigationHandlers} from './popupNavigation';
import * as thunderbirdMessageRuntime from './thunderbirdMessageRuntime';
import {createDownloadProgressHandler, createDownloadProgressQueryHandler} from './handlers/downloadProgress';
import {createUiLanguageBaseHandler} from './handlers/uiLanguageBase';
import {createContentUiCssHandler} from './handlers/contentUiCss';
import {createBrowserVideoSubtitleFrameExecutor, createVideoSubtitleFrameHandler} from './handlers/videoSubtitleFrame';
import {createTranslationCancelHandler, createTranslationRequestFallback, createTranslationRequestRegistry} from './handlers/translation';
import {createSelectionWordLookupHandler} from './handlers/selectionWordLookup';
import {isBrowserTabId} from './tabTranslationState';
import {createBrowserMaterialHandler, createBrowserVocabularyBookChangedBroadcaster, createBrowserVocabularyUndoOptions, createVocabularyBackgroundHandlers} from './handlers/vocabulary';
import {browserCapabilities} from '@/src/platform/browser/capabilities';
import {installExtensionPageMessageListener, type ExtensionPageMessageTarget} from '@/src/platform/offscreen/extensionPageMessaging';
import {createCapabilityGatedBackgroundHandlers} from './capabilityRegistry';
import {createConfigBackgroundHandlers} from './configMessageHandlers';
import {createConfigImageOcrLanguageStorage, installBrowserConfigStorageBroadcast, installBrowserTabBroadcastRuntime} from './configStorageRuntime';
import {releaseVideoSubtitleOwnerForTab} from '@/src/features/video-subtitle/background/handlers';
import {createVideoSubtitleBackgroundRuntime} from '@/src/features/video-subtitle/background/runtime';
import {createLocalModelMessageHandlers} from './localModelMessageRuntime';
import {installWritingBackgroundRuntime} from './writingRuntime';
import {installHarnessBackgroundRuntime} from './harnessRuntime';
import {installMaterialRuntimes} from './materialRuntimes';
import {createImageGlossaryContext} from './imageGlossaryContext';
import {createEmbeddedFrameBackgroundHandlers} from '@/src/features/full-page-translation/background/embeddedFrameHandlers';
import {createDocumentNavigationHandlers} from './documentNavigation';
import {buildGlossaryRevision} from '@/src/core/glossary';
import {getFeatureModelOverrideById} from '@/src/core/config/featureServices';
import type {BackgroundRuntimeContext, BackgroundMessageRuntimeOptions} from './messageRuntimeTypes';
export type {BackgroundMessageRuntimeOptions} from './messageRuntimeTypes';
function safeSubRuntime<T>(name: string, fn: () => T, fallback: T): T {
    try { return fn(); } catch (error) { console.error(`[FluentRead] 后台消息子运行时 ${name} 初始化失败:`, error); return fallback; }
}
export function installBackgroundMessageRuntime(options: BackgroundMessageRuntimeOptions): void {
    safeSubRuntime('material', () => installMaterialRuntimes(configReady), undefined);
    const writingRuntime = safeSubRuntime('writing', () => installWritingBackgroundRuntime(), undefined);
    const capabilities = options.capabilities ?? browserCapabilities;
    const tabBroadcast = safeSubRuntime('tabBroadcast', () => {
        const tabBroadcast = installBrowserTabBroadcastRuntime(capabilities.browser);
        return tabBroadcast;
    }, {registerContentReceiver: async () => undefined, queryTabs: async () => [], sendTabMessage: async () => undefined, broadcastTabMessage: async () => undefined, removeTab: async () => undefined});
    const translationRequestRegistry = createTranslationRequestRegistry();
    const imageOcrLanguageRepository = createImageOcrLanguageRepository(createConfigImageOcrLanguageStorage());
    const selectionPageZoom = createSelectionPageZoomBrowserPort(browser.tabs);
    const imageGlossaryContext = createImageGlossaryContext<BackgroundRuntimeContext>({
        ready: configReady,
        offscreenUrl: browser.runtime.getURL('/offscreen.html'),
        getSourceLanguage: () => config.from,
        getGlossaryRevision: () => buildGlossaryRevision(config.glossaryLibraries, config.glossaryEnabled),
    });
    const harnessHandler = safeSubRuntime<BackgroundMessageHandler<BackgroundRuntimeContext> | null>(
        'harness', () => installHarnessBackgroundRuntime(writingRuntime?.cancelAll), null,
    );
    const handlers: Array<BackgroundMessageHandler<BackgroundRuntimeContext>> = [
        createDictionaryRuntimeHandler(),
        ...createDocumentNavigationHandlers(),
        ...createPersonalCorrectionRuntimeHandlers<BackgroundRuntimeContext>(tabBroadcast),
        createChatGPTPlanHandler(),
        createTranslationCancelHandler(translationRequestRegistry),
        ...(harnessHandler ? [harnessHandler] : []),
        ...createQqMailFrameBackgroundHandlers({sendTabMessage: (tabId, message, options) => browser.tabs.sendMessage(tabId, message, options)}),
        ...createEmbeddedFrameBackgroundHandlers({sendTabMessage: (tabId, message, options) => browser.tabs.sendMessage(tabId, message, options)}),
        ...createNeteaseMailFrameBackgroundHandlers({sendTabMessage: (tabId, message, options) => browser.tabs.sendMessage(tabId, message, options)}),
        ...createTranslationCacheHandlers(clearTranslationCache, getTranslationCacheStats, createTranslationCacheInvalidationBroadcaster({
            ...tabBroadcast,
            warn: (message, error) => console.warn(message, error),
        })),
        ...createLocalInsightsHandlers<BackgroundRuntimeContext>((url) => url.startsWith(browser.runtime.getURL('/options.html'))),
        createPrivacyActivityHandler(getPrivacyActivityRepository(), (url) => url.startsWith(browser.runtime.getURL('/options.html'))),
        createFreeTranslationWeightsHandler({
            ready: configReady,
            getSnapshot: getFreeTranslationWeightSnapshot,
            isOptionsUrl: (url) => url.startsWith(browser.runtime.getURL('/options.html')),
        }),
        ...createConfigBackgroundHandlers<BackgroundRuntimeContext>(tabBroadcast.registerContentReceiver, options.tabTranslationStates),
        ...createProviderTestRuntimeHandlers(),
        createInputBoxTranslationHandler({
            ready: configReady,
            getConfig: () => config,
            translate: translateWithCache,
            requestRegistry: translationRequestRegistry,
        }),
        ...createPopupNavigationHandlers(capabilities),
        ...((import.meta.env.BROWSER === 'safari' || import.meta.env.BROWSER === 'chrome' || import.meta.env.BROWSER === 'edge') ? [] : (capabilities.browser === 'thunderbird' && typeof thunderbirdMessageRuntime.createThunderbirdBackgroundHandlers === 'function' ? thunderbirdMessageRuntime.createThunderbirdBackgroundHandlers<BackgroundRuntimeContext>(capabilities, browser as unknown as thunderbirdMessageRuntime.ThunderbirdMessageApi, {runtimeId: browser.runtime.id, extensionOrigin: browser.runtime.getURL('/'), tabTranslationStates: options.tabTranslationStates, onStateChanged: options.onFullPageStateChanged}) : [])),
        ...createFullPageTranslationStateHandlers({
            stateStore: options.tabTranslationStates,
            isTabId: isBrowserTabId,
            onStateChanged: options.onFullPageStateChanged,
        }),
        createSelectionWordLookupHandler({
            lookupWord: lookupSelectionDictionary,
            getDefaultTargetLanguage: () => config.to,
            translate: (request) => translateWithCache({...request, serviceOverride: config.selectionTranslationService || config.service,
                ...(getFeatureModelOverrideById(config, 'selection') ? {modelOverride: getFeatureModelOverrideById(config, 'selection')} : {})}),
            warn: (message, error) => console.warn(message, error),
        }),
        createSelectionPageZoomHandler(selectionPageZoom.getZoom),
        ...imageGlossaryContext.wrap(createCapabilityGatedBackgroundHandlers<BackgroundRuntimeContext>(capabilities, {
            areaTranslation: () => createAreaTranslationRuntime(imageOcrLanguageRepository.assertDownloaded),
            imageTranslation: () => createImageTranslationRuntime(imageOcrLanguageRepository),
        })),
        ...createSelectionTtsRuntimeHandlers(capabilities),
        createBrowserMaterialHandler({ready: configReady, config, vocabularyBook}),
        ...createVocabularyBackgroundHandlers({
            configReady, vocabularyBook,
            isVocabularyBookEnabled: () => config.vocabularyBookEnabled === true,
            isReencounterEnabled: () => config.on && config.vocabularyReencounterEnabled === true && !browser.extension.inIncognitoContext,
            isPrivateContext: () => Boolean(browser.extension.inIncognitoContext),
            ...createBrowserVocabularyUndoOptions(),
            broadcastChanged: createBrowserVocabularyBookChangedBroadcaster({
                sendRuntimeMessage: (message) => browser.runtime.sendMessage(message), ...tabBroadcast,
            }),
            logOperationFailure: (error) => console.error('[FluentRead] vocabulary book operation failed:', error),
        }),
        ...createVideoSubtitleBackgroundRuntime(),
        createVideoSubtitleFrameHandler({
            runtimeId: browser.runtime.id,
            isTabId: isBrowserTabId,
            executeScript: createBrowserVideoSubtitleFrameExecutor(browser as unknown as Parameters<typeof createBrowserVideoSubtitleFrameExecutor>[0]),
        }),
        ...createLocalModelMessageHandlers<BackgroundRuntimeContext>(),
        createDownloadProgressHandler({runtimeId: browser.runtime.id, offscreenUrl: browser.runtime.getURL('/offscreen.html'), storage: browser.storage.local}), createDownloadProgressQueryHandler({runtimeId: browser.runtime.id, storage: browser.storage.local}), createUiLanguageBaseHandler({runtimeId: browser.runtime.id}), createContentUiCssHandler({runtimeId: browser.runtime.id}),
    ];
    const router = createBackgroundMessageRouter(handlers,
        createTranslationRequestFallback({
            translate: translateWithCache,
            serializeError: serializeTranslationError,
            requestRegistry: translationRequestRegistry,
        }),
    );
    const listener = createBackgroundRuntimeMessageListener(router, (sender) => ({sender}) as BackgroundRuntimeContext);
    browser.runtime?.onMessage?.addListener(listener);
    if (capabilities.browser === 'safari') {
        safeSubRuntime('safariPageMessage', () => {
            const removePageListener = installExtensionPageMessageListener(window as unknown as ExtensionPageMessageTarget, listener);
            window.addEventListener('pagehide', removePageListener, {once: true});
        }, undefined);
    }
    safeSubRuntime('pageZoom', () => selectionPageZoom.installZoomChangeListener(), undefined);
    safeSubRuntime('videoSubtitleTabCleanup', () => browser.tabs?.onRemoved?.addListener((tabId: number) => releaseVideoSubtitleOwnerForTab(Number(tabId))), undefined);
    safeSubRuntime('configStorageBroadcast', () => installBrowserConfigStorageBroadcast(tabBroadcast), undefined);
}
