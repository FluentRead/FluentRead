/**
 * @file src/app/background/messageRuntime.ts
 * 文件职责：构建并安装后台消息总运行时，把配置、翻译、OCR、TTS、生词本、扩展面板导航和标签页状态等公开 handler 连接到 browser.runtime。
 * 主要内容：在第一轮事件循环同步注册全部类型化消息路由、流式翻译 Port 与标签页生命周期监听，遵循 MV3 ServiceWorkerGlobalScope 规范零动态 import()，同时对低频子运行时实行首次触发按需实例化以降低冷启动构造与存储开销；装配页面上下文注册表与流式翻译端口，并保留 Safari 同源消息与配置存储广播。
 * 模块边界：本文件是 composition root，只决定依赖装配、按需实例化边界和监听生命周期，不实现各 feature 的业务算法、provider 协议或存储事务；具体实现均来自 features、services、providers 与 platform。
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
import {createTranslationCancelHandler, createTranslationPageContextRegisterHandler, createTranslationPageContextRegistry, createTranslationRequestFallback, createTranslationRequestRegistry, createTranslationStreamPortHandler, type TranslationStreamPortLike} from './handlers/translation';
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
import {createVideoSemanticRuntime} from '@/src/features/video-subtitle/background/semanticRuntime';
import {createLocalModelMessageHandlers} from './localModelMessageRuntime';
import {installWritingBackgroundRuntime} from './writingRuntime';
import {installHarnessBackgroundRuntime} from './harnessRuntime';
import {installMaterialRuntimes} from './materialRuntimes';
import {createImageGlossaryContext} from './imageGlossaryContext';
import {createEmbeddedFrameBackgroundHandlers} from '@/src/features/full-page-translation/background/embeddedFrameHandlers';
import {createDocumentNavigationHandlers} from './documentNavigation';
import {buildGlossaryRevision} from '@/src/core/glossary/model';
import {getFeatureModelOverrideById} from '@/src/core/config/featureServices';
import {CONNECTION_TEST_MESSAGE, FETCH_PROVIDER_MODELS_MESSAGE} from '@/src/core/config/constants';
import {LOCAL_COMPANION_MESSAGE_TYPE} from '@/src/core/config/localCompanion';
import {EDGE_AI_CLEAR_ALL_MESSAGE, EDGE_AI_DOWNLOAD_ACTION_MESSAGE, EDGE_AI_HUB_SNAPSHOT_MESSAGE, EDGE_AI_PROBE_MIRRORS_MESSAGE} from '@/src/core/edge-ai/types';
import {PRIVACY_ACTIVITY_MESSAGE_TYPE} from '@/src/core/privacy/activity';
import {PERSONAL_CORRECTIONS_MESSAGE} from '@/src/services/personal-corrections/protocol';
import {MODEL_USAGE_MESSAGE_TYPE, TRANSLATION_STATS_MESSAGE_TYPE} from '@/src/services/stats/protocol';
import {TRANSLATION_STREAM_PORT_NAME, VISION_PROBE_CANCEL_MESSAGE, VISION_PROBE_MESSAGE} from '@/src/services/translation/types';
import {IMAGE_PROGRESS_MESSAGE_TYPE} from '@/src/features/image-translation/progress';
import {VIDEO_SUBTITLE_FRAME_INJECT_MESSAGE} from '@/src/features/video-subtitle/frameProtocol';
import {VIDEO_LOCAL_TRANSCRIPTION_STATE_MESSAGE} from '@/src/features/video-subtitle/transcription';
import {MATERIAL_MESSAGE} from '@/src/features/vocabulary/materialProtocol';
import {VOCABULARY_BOOK_CHANGED_MESSAGE, VOCABULARY_BOOK_MESSAGE} from '@/src/features/vocabulary/protocol';
import {createLazyBackgroundHandlers, createLazySingleBackgroundHandler} from './lazyMessageHandlers';
import type {BackgroundRuntimeContext, BackgroundMessageRuntimeOptions} from './messageRuntimeTypes';
export type {BackgroundMessageRuntimeOptions} from './messageRuntimeTypes';
const AREA_TYPES = ['fluentReadAreaCapture', 'fluentReadAreaTranslateCapture', 'fluentReadAreaCancel'] as const;
const IMAGE_TYPES = ['fluentReadMangaModelStatus', 'fluentReadMangaModelRemove', 'fluentReadImageOcrStatus', IMAGE_PROGRESS_MESSAGE_TYPE, 'fluentReadImageTranslate', 'fluentReadImageFetch', 'fluentReadImageCancel', 'fluentReadImageTranslateTexts', 'fluentReadImageOcrRemove', 'fluentReadImageOcrDownload'] as const;
const VIDEO_TYPES = ['fluentReadTranscribeLocalVideoAudio', 'fluentReadPrepareLocalVideoModel', 'fluentReadCancelLocalVideoTranscription', VIDEO_LOCAL_TRANSCRIPTION_STATE_MESSAGE, 'fluentReadGetActiveLocalVideoModelDownloads', 'fluentReadCancelLocalVideoModelPrepare'] as const;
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
    const pageContextRegistry = createTranslationPageContextRegistry();
    let imageOcrRepo: ReturnType<typeof createImageOcrLanguageRepository> | undefined;
    const getImageOcrLanguageRepository = () => (imageOcrRepo ??= createImageOcrLanguageRepository(createConfigImageOcrLanguageStorage()));
    const selectionPageZoom = createSelectionPageZoomBrowserPort(browser.tabs);
    const imageGlossaryContext = createImageGlossaryContext<BackgroundRuntimeContext>({
        ready: configReady, offscreenUrl: browser.runtime.getURL('/offscreen.html'),
        getSourceLanguage: () => config.from, getGlossaryRevision: () => buildGlossaryRevision(config.glossaryLibraries, config.glossaryEnabled),
    });
    const harnessHandler = safeSubRuntime<BackgroundMessageHandler<BackgroundRuntimeContext> | null>(
        'harness', () => installHarnessBackgroundRuntime(writingRuntime?.cancelAll), null,
    );
    const isOptionsUrl = (url: string) => url.startsWith(browser.runtime.getURL('/options.html'));
    const sendTabMessage = (tabId: number, message: unknown, sendOptions?: {frameId?: number}) => browser.tabs.sendMessage(tabId, message, sendOptions);
    const handlers: Array<BackgroundMessageHandler<BackgroundRuntimeContext>> = [
        createLazySingleBackgroundHandler<BackgroundRuntimeContext>('fluentReadDictionaryAnki', () => createDictionaryRuntimeHandler()),
        ...createLazyBackgroundHandlers<BackgroundRuntimeContext>(['openPaperPdf', 'openReaderArticle', 'takeReaderArticle'], () => createDocumentNavigationHandlers()),
        ...createLazyBackgroundHandlers<BackgroundRuntimeContext>([PERSONAL_CORRECTIONS_MESSAGE], () => createPersonalCorrectionRuntimeHandlers<BackgroundRuntimeContext>(tabBroadcast)),
        createLazySingleBackgroundHandler<BackgroundRuntimeContext>('chatgptPlanConnection', () => createChatGPTPlanHandler()),
        createTranslationCancelHandler(translationRequestRegistry),
        createTranslationPageContextRegisterHandler(pageContextRegistry),
        ...(harnessHandler ? [harnessHandler] : []),
        ...createQqMailFrameBackgroundHandlers({sendTabMessage}), ...createEmbeddedFrameBackgroundHandlers({sendTabMessage}), ...createNeteaseMailFrameBackgroundHandlers({sendTabMessage}),
        ...createTranslationCacheHandlers(clearTranslationCache, getTranslationCacheStats, createTranslationCacheInvalidationBroadcaster({...tabBroadcast, warn: (message, error) => console.warn(message, error)})),
        ...createLazyBackgroundHandlers<BackgroundRuntimeContext>([MODEL_USAGE_MESSAGE_TYPE, TRANSLATION_STATS_MESSAGE_TYPE], () => createLocalInsightsHandlers<BackgroundRuntimeContext>(isOptionsUrl)),
        createLazySingleBackgroundHandler<BackgroundRuntimeContext>(PRIVACY_ACTIVITY_MESSAGE_TYPE, () => createPrivacyActivityHandler(getPrivacyActivityRepository(), isOptionsUrl)),
        createFreeTranslationWeightsHandler({ready: configReady, getSnapshot: getFreeTranslationWeightSnapshot, isOptionsUrl}),
        ...createConfigBackgroundHandlers<BackgroundRuntimeContext>(tabBroadcast.registerContentReceiver, options.tabTranslationStates),
        ...createLazyBackgroundHandlers<BackgroundRuntimeContext>([CONNECTION_TEST_MESSAGE, FETCH_PROVIDER_MODELS_MESSAGE, VISION_PROBE_MESSAGE, VISION_PROBE_CANCEL_MESSAGE], () => createProviderTestRuntimeHandlers() as unknown as readonly BackgroundMessageHandler<BackgroundRuntimeContext>[]),
        createInputBoxTranslationHandler({ready: configReady, getConfig: () => config, translate: translateWithCache, requestRegistry: translationRequestRegistry}),
        ...createPopupNavigationHandlers(capabilities),
        ...((import.meta.env.BROWSER === 'safari' || import.meta.env.BROWSER === 'chrome' || import.meta.env.BROWSER === 'edge') ? [] : (capabilities.browser === 'thunderbird' && typeof thunderbirdMessageRuntime.createThunderbirdBackgroundHandlers === 'function' ? thunderbirdMessageRuntime.createThunderbirdBackgroundHandlers<BackgroundRuntimeContext>(capabilities, browser as unknown as thunderbirdMessageRuntime.ThunderbirdMessageApi, {runtimeId: browser.runtime.id, extensionOrigin: browser.runtime.getURL('/'), tabTranslationStates: options.tabTranslationStates, onStateChanged: options.onFullPageStateChanged}) : [])),
        ...createFullPageTranslationStateHandlers({stateStore: options.tabTranslationStates, isTabId: isBrowserTabId, onStateChanged: options.onFullPageStateChanged}),
        createSelectionWordLookupHandler({
            lookupWord: lookupSelectionDictionary, getDefaultTargetLanguage: () => config.to,
            translate: (request) => translateWithCache({...request, serviceOverride: config.selectionTranslationService || config.service,
                ...(getFeatureModelOverrideById(config, 'selection') ? {modelOverride: getFeatureModelOverrideById(config, 'selection')} : {})}),
            warn: (message, error) => console.warn(message, error),
        }),
        createSelectionPageZoomHandler(selectionPageZoom.getZoom),
        ...imageGlossaryContext.wrap(createCapabilityGatedBackgroundHandlers<BackgroundRuntimeContext>(capabilities, {
            areaTranslation: () => createLazyBackgroundHandlers<BackgroundRuntimeContext>(AREA_TYPES, () => createAreaTranslationRuntime(getImageOcrLanguageRepository().assertDownloaded) as unknown as readonly BackgroundMessageHandler<BackgroundRuntimeContext>[]),
            imageTranslation: () => createLazyBackgroundHandlers<BackgroundRuntimeContext>(IMAGE_TYPES, () => createImageTranslationRuntime(getImageOcrLanguageRepository()) as unknown as readonly BackgroundMessageHandler<BackgroundRuntimeContext>[]),
        })),
        ...createSelectionTtsRuntimeHandlers(capabilities),
        ...createLazyBackgroundHandlers<BackgroundRuntimeContext>([MATERIAL_MESSAGE, VOCABULARY_BOOK_CHANGED_MESSAGE, VOCABULARY_BOOK_MESSAGE], () => [
            createBrowserMaterialHandler({ready: configReady, config, vocabularyBook}),
            ...createVocabularyBackgroundHandlers({
                configReady, vocabularyBook, isVocabularyBookEnabled: () => config.vocabularyBookEnabled === true,
                isReencounterEnabled: () => config.on && config.vocabularyReencounterEnabled === true && !browser.extension.inIncognitoContext,
                isPrivateContext: () => Boolean(browser.extension.inIncognitoContext), ...createBrowserVocabularyUndoOptions(),
                broadcastChanged: createBrowserVocabularyBookChangedBroadcaster({sendRuntimeMessage: (message) => browser.runtime.sendMessage(message), ...tabBroadcast}),
                logOperationFailure: (error) => console.error('[FluentRead] vocabulary book operation failed:', error),
            }),
        ] as unknown as readonly BackgroundMessageHandler<BackgroundRuntimeContext>[]),
        ...createLazyBackgroundHandlers<BackgroundRuntimeContext>(VIDEO_TYPES, () => createVideoSubtitleBackgroundRuntime() as readonly BackgroundMessageHandler<BackgroundRuntimeContext>[]),
        ...createLazyBackgroundHandlers<BackgroundRuntimeContext>(
            ['fluentReadSegmentVideoSemantics', 'fluentReadCancelVideoSemantics'],
            () => createVideoSemanticRuntime(),
        ),
        createLazySingleBackgroundHandler<BackgroundRuntimeContext>(VIDEO_SUBTITLE_FRAME_INJECT_MESSAGE, () => createVideoSubtitleFrameHandler({
            runtimeId: browser.runtime.id, isTabId: isBrowserTabId,
            executeScript: createBrowserVideoSubtitleFrameExecutor(browser as unknown as Parameters<typeof createBrowserVideoSubtitleFrameExecutor>[0]),
        })),
        ...createLazyBackgroundHandlers<BackgroundRuntimeContext>([EDGE_AI_HUB_SNAPSHOT_MESSAGE, EDGE_AI_PROBE_MIRRORS_MESSAGE, EDGE_AI_DOWNLOAD_ACTION_MESSAGE, EDGE_AI_CLEAR_ALL_MESSAGE, LOCAL_COMPANION_MESSAGE_TYPE], () => createLocalModelMessageHandlers<BackgroundRuntimeContext>()),
        createDownloadProgressHandler({runtimeId: browser.runtime.id, offscreenUrl: browser.runtime.getURL('/offscreen.html'), storage: browser.storage.local}), createDownloadProgressQueryHandler({runtimeId: browser.runtime.id, storage: browser.storage.local}), createUiLanguageBaseHandler({runtimeId: browser.runtime.id}), createContentUiCssHandler({runtimeId: browser.runtime.id}),
    ];
    const router = createBackgroundMessageRouter(handlers, createTranslationRequestFallback({translate: translateWithCache, serializeError: serializeTranslationError, requestRegistry: translationRequestRegistry, pageContextRegistry}));
    const listener = createBackgroundRuntimeMessageListener(router, (sender) => ({sender}) as BackgroundRuntimeContext);
    browser.runtime?.onMessage?.addListener(listener);
    safeSubRuntime('translationStreamPort', () => {
        const handleStreamPort = createTranslationStreamPortHandler({translate: translateWithCache, serializeError: serializeTranslationError, pageContextRegistry});
        browser.runtime?.onConnect?.addListener((port: {name?: string}) => { if (port?.name === TRANSLATION_STREAM_PORT_NAME) handleStreamPort(port as unknown as TranslationStreamPortLike); });
    }, undefined);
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
