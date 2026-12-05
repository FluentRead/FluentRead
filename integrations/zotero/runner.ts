/**
 * @file integrations/zotero/runner.ts
 * 文件职责：在 Zotero 主窗口隐藏内容帧内托管单例 PDF 翻译引擎、持久队列、可持久化划词/摘要缓存与连接测试代理，确保关闭任务面板不中断后台翻译，并让工作台无需重复打包 PDF 引擎。
 * 主要内容：安装 Zotero 7 运行时补丁，挂载共享 ZoteroTaskQueue 与持久化 ZoteroTextTranslationCache（1.5s 防抖落盘 + 关闭 flush），响应宿主设置广播，并向原生层与任务面板暴露统一 LiveQueueBridge（含 testConnection / peekTranslation / 缓存统计与清理）。
 * 模块边界：不包含任何可见界面；文件、文献与偏好持久化均通过注入的 ZoteroHost 执行。
 */
import {getErrorMessage, installZoteroRuntimeCompat} from './compat';
import type {
    AttachmentRef,
    ConnectionTestResult,
    LiveQueueBridge,
    SelectionTranslateOptions,
    TaskEnqueueOverrides,
    TranslationSettings,
    ZoteroHost,
} from './contracts';
import {createZoteroEngine} from './engine';
import {createZoteroFontLoader} from './fontCache';
import {ZoteroTaskQueue} from './queue';
import {normalizePdfPageRange, normalizeSettings} from './settings';
import {testZoteroTranslationConnection} from './translation';
import {ZoteroTextTranslationCache} from './translationCache';

installZoteroRuntimeCompat();

export interface RunnerStartOptions {
    host: ZoteroHost;
    locale?: string;
}

export interface RunnerHandle {
    bridge: LiveQueueBridge;
    dispose(): Promise<void>;
}

export async function startZoteroRunner(options: RunnerStartOptions): Promise<RunnerHandle> {
    const {host} = options;
    let currentSettings: TranslationSettings = normalizeSettings(await host.loadSettings());
    const unsubscribeSettings = host.subscribeSettings?.(next => {
        currentSettings = normalizeSettings(next);
    });
    const engine = createZoteroEngine({
        pdfFontLoader: host.fontCache ? createZoteroFontLoader(host.fontCache) : undefined,
        locale: options.locale ?? host.locale,
    });
    const textCache = new ZoteroTextTranslationCache({
        maxEntries: 1024,
        persistDebounceMs: 1500,
        onPersist: host.saveTranslationCache
            ? entries => host.saveTranslationCache!(entries)
            : undefined,
    });
    if (host.loadTranslationCache) {
        try {
            textCache.hydrate(await host.loadTranslationCache());
        } catch { /* ignore corrupted cache hydration */ }
    }
    const queue = new ZoteroTaskQueue(host, engine, () => ({...currentSettings}));
    await queue.initialize();

    let disposed = false;
    const bridge: LiveQueueBridge = {
        get tasks() {return queue.tasks;},
        subscribe(listener) {return queue.subscribe(listener);},
        enqueue(attachments?: AttachmentRef[], settingsOverride?: TaskEnqueueOverrides) {
            const pageRange = normalizePdfPageRange(settingsOverride?.pageRange);
            const effective = settingsOverride
                ? {
                    ...normalizeSettings({...currentSettings, ...settingsOverride}),
                    ...(pageRange ? {pageRange} : {}),
                }
                : {...currentSettings};
            return queue.enqueue(attachments, effective);
        },
        pause(id) {return queue.pause(id);},
        pauseAll() {return queue.pauseAll();},
        resume(id) {return queue.resume(id);},
        resumeAll() {return queue.resumeAll();},
        retryFailed() {return queue.retryFailed();},
        retryWithCurrentSettings(id) {return queue.retryWithCurrentSettings(id);},
        cancel(id) {return queue.cancel(id);},
        removeTask(id) {return queue.removeTask(id);},
        clearFinished() {return queue.clearFinished();},
        saveBilingualNote(id) {return queue.saveBilingualNote(id);},
        isSavingNote(id) {return queue.isSavingNote(id);},
        getTaskForAttachment(attachmentID) {return queue.getTaskForAttachment(attachmentID);},
        peekTranslation(text: string, selOptions?: Pick<SelectionTranslateOptions, 'sourceLanguage' | 'targetLanguage'>) {
            const snapshot: TranslationSettings = {
                ...currentSettings,
                ...(selOptions?.sourceLanguage ? {sourceLanguage: selOptions.sourceLanguage} : {}),
                ...(selOptions?.targetLanguage ? {targetLanguage: selOptions.targetLanguage} : {}),
            };
            return textCache.peekText(text, snapshot);
        },
        translateSelection(text: string, signal?: AbortSignal, selOptions?: SelectionTranslateOptions) {
            const snapshot: TranslationSettings = {
                ...currentSettings,
                ...(selOptions?.sourceLanguage ? {sourceLanguage: selOptions.sourceLanguage} : {}),
                ...(selOptions?.targetLanguage ? {targetLanguage: selOptions.targetLanguage} : {}),
            };
            return textCache.getOrTranslate(
                text,
                snapshot,
                activeSignal => engine.selection(text, snapshot, activeSignal),
                signal,
                Boolean(selOptions?.bypassCache),
            );
        },
        async testConnection(settingsToTest: TranslationSettings, signal?: AbortSignal): Promise<ConnectionTestResult> {
            const startedAt = Date.now();
            try {
                const sample = await testZoteroTranslationConnection(normalizeSettings(settingsToTest), {}, signal);
                return {ok: true, sample, latencyMs: Math.max(0, Date.now() - startedAt)};
            } catch (error) {
                return {
                    ok: false,
                    error: getErrorMessage(error, '连接测试失败'),
                    latencyMs: Math.max(0, Date.now() - startedAt),
                };
            }
        },
        getCacheStats() {
            return {entries: textCache.size};
        },
        async clearTranslationCache() {
            textCache.clear(false);
            if (host.clearTranslationCache) return await host.clearTranslationCache();
            if (host.saveTranslationCache) {
                await host.saveTranslationCache([]);
                return true;
            }
            return true;
        },
    };

    const dispose = async () => {
        if (disposed) return;
        disposed = true;
        unsubscribeSettings?.();
        await textCache.flush().catch(() => undefined);
        textCache.clear(false);
        await queue.dispose();
    };

    return {bridge, dispose};
}

interface RunnerWindow extends Window {
    FluentReadRunner?: {
        start(options: RunnerStartOptions): Promise<RunnerHandle>;
    };
}

if (typeof window !== 'undefined') {
    (window as RunnerWindow).FluentReadRunner = {start: startZoteroRunner};
}
