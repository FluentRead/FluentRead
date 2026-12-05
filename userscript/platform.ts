import {createVisionProbeHandlers} from '@/src/app/background/handlers/visionProbe';
import {modelVisionProbe} from '@/src/app/translation/visionProbeRuntime';
import {runTranslationServiceConnectionTest} from '@/src/providers/translation/connectionTest';
import {normalizeConfig} from '@/src/core/config/model';
import {
    applyConfigHistoryAction,
    config,
    configReady,
    CONFIG_HISTORY_MESSAGE,
    CONFIG_PERSIST_BATCH_MESSAGE,
    CONFIG_PERSIST_MESSAGE,
    CONFIG_STORAGE_KEY,
    getConfigRevision,
    parseStoredConfig,
    prepareConfigPatchRequest,
    prepareConfigSaveRequest,
    saveConfig,
} from '@/src/services/config/store';
import {
    extractConfigCredentials,
    LOCAL_CREDENTIALS_STORAGE_KEY,
    mergeConfigCredentials,
    parseStoredCredentials,
} from '@/src/core/config/credentials';
import {
    CONFIG_COUNT_INCREMENT_MESSAGE,
    parseConfigCountIncrement,
    parseConfigCountOperationId,
} from '@/src/services/config/count';
import {incrementUserscriptConfigCount} from './count';
import {CONNECTION_TEST_MESSAGE} from '@/src/core/config/constants';
import {
    cleanupTranslationCache,
    clearTranslationCache,
    translateWithCache,
} from '@/src/app/translation/runtime';
import {lookupWord} from '@/src/features/selection-translation/services/wordDictionary';
import {createInputBoxTranslationHandler} from '@/src/features/input-translation/background';
import {
    dispatchContentNotification,
    setPlatformMessageHandler,
    UNHANDLED_RUNTIME_MESSAGE,
    type UserscriptRuntimePort,
} from './browser';
import {createUserscriptReadingRuntime} from './readingRuntime';
import {
    attachTranslationGlossaryContext,
    attachTranslationRequestControl,
    createTranslationProviderConfigSnapshot,
} from '@/src/services/translation/requestSnapshot';
import {createTranslationRequestRegistry, parseTranslationRequest} from '@/src/app/background/handlers/translation';
import {TRANSLATION_CANCEL_MESSAGE_TYPE} from '@/src/services/translation/types';
import {configStorage} from './storage';
import {
    createConfigPersistenceBatchHandler,
    createConfigPersistenceHandler,
} from '@/src/app/background/handlers/configPersistence';
import {createModelUsageHandler, MODEL_USAGE_MESSAGE_TYPE} from '@/src/app/background/handlers/modelUsage';
import {getModelUsageRepository} from '@/src/platform/storage/modelUsageRepository';
import {
    createVocabularyBookChangedMessage,
    createVocabularyBookHandler,
} from '@/src/features/vocabulary/background/handler';
import {VOCABULARY_BOOK_MESSAGE} from '@/src/features/vocabulary/protocol';
import {vocabularyBook} from '@/src/features/vocabulary/repository';
import {isUserscriptSettingsUrl} from './settingsPage';
import {isUserscriptPrivateContext} from './api';
import {createMemoryVocabularyUndo} from './memoryVocabularyUndo';

const UNSUPPORTED_CAPABILITY_MESSAGE = '该功能依赖浏览器扩展权限，userscript 版本暂不支持';

export interface UserscriptOpenOptionsPageRequest {
    section?: string;
    service?: string;
    newTab?: boolean;
}

export interface UserscriptPlatformHandlers {
    openOptionsPage: (options?: UserscriptOpenOptionsPageRequest) => Promise<void> | void;
    openQuickPanel?: () => Promise<void> | void;
    toggleCurrentPageTranslation?: () => Promise<unknown> | unknown;
    startSectionTranslation?: () => Promise<unknown> | unknown;
    clearTranslationCache?: () => Promise<void> | void;
    isSettingsOpen?: () => boolean;
}

export type UserscriptPlatformTarget =
    | ((section?: string) => Promise<void> | void)
    | UserscriptPlatformHandlers;

export type UserscriptPlatformMessageHandler = ((message: any) => Promise<any>) & {
    connect: (port: UserscriptRuntimePort) => void;
    dispose: () => void;
};

/**
 * 统一独立版 userscript 后台消息适配层：合并完整设置的权威快照、CAS/批量持久化、
 * 模型用量、单词本内存撤销与通用翻译、取消、查词、缓存和快捷面板动作契约。
 */
export function createPlatformMessageHandler(
    openSettings: (section?: string) => Promise<void> | void,
): UserscriptPlatformMessageHandler;
export function createPlatformMessageHandler(
    handlers: UserscriptPlatformHandlers,
): UserscriptPlatformMessageHandler;
export function createPlatformMessageHandler(
    target: UserscriptPlatformTarget,
): UserscriptPlatformMessageHandler;
export function createPlatformMessageHandler(target: UserscriptPlatformTarget): UserscriptPlatformMessageHandler {
    const visionHandlers = createVisionProbeHandlers({
        ready: configReady,
        getConfig: () => config,
        isSettingsUrl: () => true,
        resolve: modelVisionProbe.resolve,
    });
    const requestRegistry = createTranslationRequestRegistry();
    let reading: ReturnType<typeof createUserscriptReadingRuntime> | undefined;
    const getReading = () => reading ??= createUserscriptReadingRuntime();
    let disposed = false;
    const requestContext = {sender: {url: globalThis.location?.href}};

    // Options 表单可能先乐观更新同一 realm 的 config；CAS 必须以已提交快照为准。
    let committedConfig = normalizeConfig(config);
    const stopWatching: Array<() => void> = [];
    // bootstrap 已等待 configReady；同步取得基线，后续只消费 GM 权威记录，避开乐观 UI 通知。
    stopWatching.push(configStorage.watch(CONFIG_STORAGE_KEY, (value) => {
        if (disposed) return;
        const parsed = parseStoredConfig(value);
        if (parsed) committedConfig = normalizeConfig(mergeConfigCredentials(parsed, extractConfigCredentials(committedConfig)));
    }));
    stopWatching.push(configStorage.watch(LOCAL_CREDENTIALS_STORAGE_KEY, (value) => {
        if (disposed) return;
        committedConfig = normalizeConfig(mergeConfigCredentials(
            committedConfig,
            parseStoredCredentials(value) || extractConfigCredentials({}),
        ));
    }));

    const isTrustedSettingsContext = (url: string): boolean => (
        isUserscriptSettingsUrl(url)
        || (typeof target !== 'function' && typeof target.isSettingsOpen === 'function' && target.isSettingsOpen())
    );

    const configPersistenceHandler = createConfigPersistenceHandler({
        ready: configReady,
        getCurrentConfig: () => committedConfig,
        prepareConfigPatchRequest,
        prepareConfigSaveRequest,
        saveConfig,
        getCurrentRevision: getConfigRevision,
        isExtensionUrl: isTrustedSettingsContext,
    });
    const configPersistenceBatchHandler = createConfigPersistenceBatchHandler(configPersistenceHandler);
    const modelUsageHandler = createModelUsageHandler(getModelUsageRepository(), isTrustedSettingsContext);
    const vocabularyBookHandler = createVocabularyBookHandler({
        configReady,
        isVocabularyBookEnabled: () => config.vocabularyBookEnabled === true,
        vocabularyBook,
        broadcastChanged: (reason, entryId) => {
            dispatchContentNotification(createVocabularyBookChangedMessage(reason, entryId));
        },
        logOperationFailure: (error) => console.error('[FluentRead userscript] 单词本操作失败', error),
    });

    // 脚本环境不创建明文持久撤销；关闭页面后只保留既有收藏数据。
    const memoryUndo = createMemoryVocabularyUndo(vocabularyBook, (reason, entryId) => {
        dispatchContentNotification(createVocabularyBookChangedMessage(reason, entryId));
    });

    const inputBoxTranslationHandler = createInputBoxTranslationHandler({
        ready: configReady,
        getConfig: () => config,
        translate: translateWithCache,
        requestRegistry,
    });

    const handle = async (message: any): Promise<any> => {
        if (disposed) return UNHANDLED_RUNTIME_MESSAGE;
        if (message?.type === 'fluentReadHarness') return getReading().handle(message);
        if (!message || typeof message !== 'object') return UNHANDLED_RUNTIME_MESSAGE;

        const visionHandler = visionHandlers.find(handler => handler.type === message.type);
        if (visionHandler) {
            try {return await visionHandler.handle(message, {});}
            catch {return {success: false, error: '识图检测失败，请检查服务配置后重试'};}
        }

        if (message.type === 'openOptionsPage') {
            const section = typeof message.section === 'string' ? message.section : undefined;
            const service = typeof message.service === 'string' ? message.service : undefined;
            const newTab = typeof message.newTab === 'boolean' ? message.newTab : undefined;
            if (typeof target === 'function') {
                await target(section);
            } else {
                await target.openOptionsPage({
                    ...(section !== undefined ? {section} : {}),
                    ...(service !== undefined ? {service} : {}),
                    ...(newTab !== undefined ? {newTab} : {}),
                });
            }
            return {success: true};
        }

        if (message.type === 'userscriptOpenQuickPanel') {
            if (typeof target !== 'function' && typeof target.openQuickPanel === 'function') {
                await target.openQuickPanel();
                return {success: true};
            }
            return UNHANDLED_RUNTIME_MESSAGE;
        }

        if (message.type === 'userscriptStartSectionTranslation') {
            if (typeof target !== 'function' && typeof target.startSectionTranslation === 'function') {
                const result = await target.startSectionTranslation();
                return result !== undefined ? result : {success: true};
            }
            return UNHANDLED_RUNTIME_MESSAGE;
        }

        if (message.type === 'userscriptTogglePageTranslation') {
            if (typeof target !== 'function' && typeof target.toggleCurrentPageTranslation === 'function') {
                const result = await target.toggleCurrentPageTranslation();
                return result !== undefined ? result : {success: true};
            }
            return UNHANDLED_RUNTIME_MESSAGE;
        }

        if (message.type === 'fullPageTranslationState') return {success: true};

        if (message.type === MODEL_USAGE_MESSAGE_TYPE) {
            return modelUsageHandler.handle(message, {sender: {url: globalThis.location?.href || ''}});
        }

        if (message.type === VOCABULARY_BOOK_MESSAGE) {
            if (['removeWithUndo', 'listUndo', 'restoreUndo', 'discardUndo'].includes(message.action)) {
                if (isUserscriptPrivateContext()) {
                    return {success: false, error: {code: 'invalid-input', message: '无痕窗口不能管理撤销记录'}};
                }
                return memoryUndo(message);
            }
            if (message.action === 'clear') {
                if (!memoryUndo.beginClear()) {
                    return {success: false, error: {code: 'invalid-input', message: '操作进行中，请稍后重试'}};
                }
                let success = false;
                try {
                    const result = await vocabularyBookHandler.handle(message, {
                        sender: {tab: {incognito: isUserscriptPrivateContext()}},
                    });
                    success = result.success;
                    return result;
                } finally {
                    memoryUndo.endClear(success);
                }
            }
            return vocabularyBookHandler.handle(message, {
                sender: {tab: {incognito: isUserscriptPrivateContext()}},
            });
        }

        if (message.type === CONFIG_PERSIST_MESSAGE) {
            return configPersistenceHandler.handle(message, {
                sender: {url: globalThis.location?.href || '', tab: {id: 1}, frameId: 0},
            });
        }

        if (message.type === CONFIG_PERSIST_BATCH_MESSAGE) {
            return configPersistenceBatchHandler.handle(message, {
                sender: {url: globalThis.location?.href || '', tab: {id: 1}, frameId: 0},
            });
        }

        if (message.type === CONFIG_COUNT_INCREMENT_MESSAGE) {
            const delta = parseConfigCountIncrement(message.delta);
            if (delta === null) return {success: false, error: '无效的翻译计数增量'};
            const operationId = parseConfigCountOperationId(message.operationId);
            if (operationId === null) return {success: false, error: '无效的翻译计数操作标识'};
            const count = await incrementUserscriptConfigCount(delta, operationId);
            // local:config.count 只是可重建投影。热路径不写整份配置，避免较旧投影覆盖跨标签计数。
            config.count = count;
            return {success: true, count};
        }

        if (message.type === CONFIG_HISTORY_MESSAGE) {
            const action = message.action === 'undo' || message.action === 'redo' || message.action === 'restore'
                ? message.action
                : null;
            if (!action) return {success: false, error: '无效的配置历史操作'};
            const history = await applyConfigHistoryAction(action, typeof message.version === 'number' ? message.version : undefined);
            return {success: true, history};
        }

        if (message.type === CONNECTION_TEST_MESSAGE) {
            await configReady;
            try {
                const result = await runTranslationServiceConnectionTest(String(message.service || ''), {
                    configSnapshot: createTranslationProviderConfigSnapshot(config),
                    keyIndex: message.keyIndex,
                    keyRevision: message.keyRevision,
                    freeProviderId: message.freeProviderId,
                });
                return {success: true, ...result};
            } catch (error) {
                return {success: false, error: error instanceof Error ? error.message : String(error)};
            }
        }

        if (message.type === 'inputBoxTranslation') {
            try {
                return await inputBoxTranslationHandler.handle(message, requestContext);
            } catch (error) {
                return {success: false, error: error instanceof Error ? error.message : String(error)};
            }
        }

        if (message.type === TRANSLATION_CANCEL_MESSAGE_TYPE) {
            try {return requestRegistry.cancel(message.clientRequestId, requestContext);}
            catch (error) {return {success: false, error: error instanceof Error ? error.message : String(error)};}
        }

        if (message.type === 'selectionWordLookup') {
            try {
                return {success: true, data: await lookupWord(String(message.word || ''), config.selectionDictionarySource)};
            } catch (error) {
                return {success: false, error: error instanceof Error ? error.message : String(error)};
            }
        }

        if (message.type === 'selectionTts' || message.type === 'selectionTtsGoogle' || message.type === 'selectionTtsStop') {
            return {success: false, error: 'userscript 使用网页语音回退'};
        }

        if (message.type === 'clearTranslationCache') {
            if (typeof target !== 'function' && typeof target.clearTranslationCache === 'function') {
                await target.clearTranslationCache();
            } else {
                await clearTranslationCache();
            }
            dispatchContentNotification({type: 'translationCacheCleared'});
            return {success: true};
        }

        if (message.type === 'userscriptCacheMaintenance') {
            await cleanupTranslationCache();
            return {success: true};
        }

        if (typeof message.type === 'string' && (
            message.type === 'toggleSelectionAreaTranslator' ||
            message.type === 'toggleImageTranslator' ||
            message.type.startsWith('fluentReadImage') ||
            message.type.startsWith('fluentReadArea')
        )) {
            return {success: false, error: UNSUPPORTED_CAPABILITY_MESSAGE};
        }

        // 普通翻译沿用无 type 协议；未知 typed 消息不能因携带 origin 而进入 provider。
        if (!Array.isArray(message) && !Object.hasOwn(message, 'type') && Object.hasOwn(message, 'origin')
            && (typeof message.origin === 'string' || Array.isArray(message.origin))) {
            const request = attachTranslationGlossaryContext(parseTranslationRequest(message), {
                pageUrl: globalThis.location?.href,
                context: message.glossaryContext === 'video' ? 'video' : 'page',
            });
            if (!message.clientRequestId) return translateWithCache(request);
            return requestRegistry.run(message.clientRequestId, requestContext, (signal, ownershipKey) => (
                translateWithCache(attachTranslationRequestControl(request, {signal, ownershipKey}))
            ));
        }

        return UNHANDLED_RUNTIME_MESSAGE;
    };

    return Object.assign(handle, {
        connect: (port: UserscriptRuntimePort) => {
            if (disposed) port.disconnect(); else getReading().connect(port);
        },
        dispose() {
            if (disposed) return;
            disposed = true;
            memoryUndo.dispose();
            let failed = false;
            let firstError: unknown;
            // 清空归属后再逐个释放，允许 stop 同步重入；首个异常不能阻断另一订阅。
            for (const stop of [...stopWatching.splice(0), () => reading?.dispose()]) {
                try {stop();} catch (error) {
                    if (!failed) {failed = true; firstError = error;}
                }
            }
            if (failed) throw firstError;
        },
    });
}

/** 创建并立即注册统一的 userscript 平台消息处理器。 */
export function installUserscriptPlatform(handlers: UserscriptPlatformHandlers) {
    const handler = createPlatformMessageHandler(handlers);
    setPlatformMessageHandler(handler);
    return handler;
}
