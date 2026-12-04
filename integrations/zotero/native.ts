/**
 * @file integrations/zotero/native.ts
 * 文件职责：管理 Zotero 插件的生命周期、后台常驻翻译引擎、原生工具栏/侧栏/偏好设置/菜单与阅读器深度融合。
 * 主要内容：冷启动异步初始化、隐藏后台 runner 帧托管持久队列（关窗不中断）、原生 ProgressWindow 实时进度提示、主文献库工具栏图标按钮、阅读器纯图标双按钮与内联划词翻译、右侧 ItemPaneManager 双语分区、Zotero 原生 PreferencePanes 设置页、MenuManager/XUL 图标化菜单与可选文献列表状态列。
 * 模块边界：不直接读写用户文件系统；原生数据访问委托 ZoteroHost，长文 PDF 解析与队列交给后台 runner（无帧环境回退工作台窗口）。
 */
import {translationLanguageOptions} from '../../src/core/language/catalog';
import {createZoteroHost, isGeneratedAttachment, resolveAttachmentDisplayTitle, type NativeEnvironment} from './platform';
import type {
    AttachmentRef,
    AttachmentRelation,
    LiveQueueBridge,
    SelectionTranslateOptions,
    TranslationSettings,
    TranslationTask,
    ZoteroHost,
} from './contracts';
import {formatServiceDisplayName} from './serviceCatalog';
import {appendGlossaryEntry, defaultSettings, normalizeSettings} from './settings';
import {createZoteroTranslator, testZoteroTranslationConnection} from './translation';
import {translationCacheKey, ZoteroTextTranslationCache} from './translationCache';
import {escapeNoteHtml, taskSettings} from './queue';
import {renderNativeItemPane, type SelectionSnapshot} from './nativeItemPane';
import {buildInlineSelectionWidget, buildReaderToolbarControls} from './nativeReaderUI';
import {attachPdfReaderAssist, type PdfReaderAssistController} from './readingAssist';

const WORKSPACE_URL = 'chrome://fluentread/content/workspace.html';
const RUNNER_URL = 'chrome://fluentread/content/runner.html';
const PREF_PANE_URL = 'chrome://fluentread/content/preferences.xhtml';
const ICON_BRAND_16 = 'chrome://fluentread/content/icons/16.png';
const ICON_BRAND_32 = 'chrome://fluentread/content/icons/32.png';
const ICON_BRAND_48 = 'chrome://fluentread/content/icons/48.png';
const ICON_MONO_16 = 'chrome://fluentread/content/icons/fluentread-16.svg';
const ICON_MONO_20 = 'chrome://fluentread/content/icons/fluentread-20.svg';
const MAIN_TOOLBAR_STYLE_ID = 'fluentread-zotero-main-toolbar-style';
const APP_SHUTDOWN = 2;
const DISPOSE_TIMEOUT_MS = 2500;
const APP_SHUTDOWN_DISPOSE_TIMEOUT_MS = 1000;

export interface WorkspaceOptions {
    host?: ZoteroHost;
    bridge?: LiveQueueBridge;
    locale?: string;
    initialSelection?: boolean;
    autoTranslate?: boolean;
    attachments?: AttachmentRef[];
    selection?: {attachmentID: number; text: string; page?: number};
}
export interface BootstrapData {id: string; version: string; rootURI: string}
export interface BootstrapEnvironment {
    Zotero: any;
    Services: any;
    Components: any;
    IOUtils: NativeEnvironment['IOUtils'];
    PathUtils: NativeEnvironment['PathUtils'];
    DOMParser: typeof DOMParser;
}

function isReadableReaderAttachment(item: any): boolean {
    if (!item || item.deleted) return false;
    return Boolean(
        item.isPDFAttachment?.()
        || item.isEPUBAttachment?.()
        || item.isSnapshotAttachment?.()
        || item.attachmentContentType === 'application/epub+zip'
        || item.attachmentContentType === 'text/html',
    );
}

function isBilingualGeneratedAttachment(item: any): boolean {
    if (!isGeneratedAttachment(item)) return false;
    const fileName = String(item.attachmentFilename || '');
    const title = String(item.getField?.('title') || '');
    if (/-translated\.pdf$/iu.test(fileName)) return false;
    return /-bilingual\.pdf$/iu.test(fileName) || /双语|bilingual/iu.test(title);
}

async function copyTextSafe(text: string, doc: Document): Promise<boolean> {
    try {
        const nav = doc.defaultView?.navigator;
        if (nav?.clipboard && typeof nav.clipboard.writeText === 'function') {
            await nav.clipboard.writeText(text);
            return true;
        }
    } catch { /* fallback below */ }
    try {
        const area = doc.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.cssText = 'position:fixed;opacity:0;';
        doc.body?.appendChild(area);
        area.select?.();
        const ok = typeof (doc as any).execCommand === 'function' ? Boolean((doc as any).execCommand('copy')) : false;
        area.remove();
        return ok;
    } catch {
        return false;
    }
}

export function createNativeIntegration(environment: BootstrapEnvironment) {
    const zotero = environment?.Zotero;
    const mounted = new Map<any, () => void>();
    const readerCleanups = new Set<{node: Element; refresh?: () => void; cleanup: () => void}>();
    const readerAssists = new Map<Document, PdfReaderAssistController>();
    const notificationsByWindow = new Map<any, Map<any, ReturnType<typeof setTimeout>>>();
    const toolbarButtons = new Set<HTMLElement>();
    const registeredMenuIDs: string[] = [];
    const inlineTextCache = new ZoteroTextTranslationCache();
    let registeredPrefPaneID: string | undefined;
    let registeredSectionID: string | undefined;
    let registeredColumnID: string | undefined;
    let host: ZoteroHost | undefined;
    let currentSettings: TranslationSettings = {...defaultSettings};
    let unsubscribeSettings: (() => void) | undefined;
    let runnerIframe: HTMLIFrameElement | undefined;
    let runnerBridge: LiveQueueBridge | undefined;
    let runnerDispose: (() => Promise<void>) | undefined;
    let runnerBootPromise: Promise<LiveQueueBridge | undefined> | undefined;
    let runnerQueueUnsub: (() => void) | undefined;
    let workspace: any;
    let workspaceUnloadCleanup: (() => void) | undefined;
    let lastSelection: SelectionSnapshot | undefined;
    let lastItemPaneRefresh: (() => void) | undefined;
    let progressTracker: {taskID: string; popup: any; itemProgress: any} | undefined;
    let pluginID = 'fluentread@fluentread.app';
    let pluginRootURI = '';
    let startupGeneration = 0;
    let starting = false;
    let ready = false;
    let disposed = true;
    let readerListenersRegistered = false;
    let usingMenuManager = false;

    const currentLocale = () => {
        const raw = zotero?.locale;
        return typeof raw === 'string' && raw.trim() ? raw.trim() : 'zh-CN';
    };
    const label = (zh: string, en: string) => currentLocale().toLowerCase().startsWith('zh') ? zh : en;
    const logError = (context: string, error: unknown) => {
        try {
            if (typeof zotero?.logError === 'function') {
                zotero.logError(error instanceof Error ? error : new Error(`[FluentRead] ${context}: ${String(error)}`));
            } else if (typeof zotero?.debug === 'function') {
                zotero.debug(`[FluentRead] ${context}: ${error instanceof Error ? error.stack || error.message : String(error)}`);
            }
        } catch { /* ignore logging failure */ }
    };

    const notify = (message: string, targetWindow?: any) => {
        const win = targetWindow || zotero?.getMainWindow?.();
        if (!win || !zotero?.ProgressWindow) return;
        try {
            const popup = new zotero.ProgressWindow({window: win, closeOnClick: true});
            popup.changeHeadline(label('流畅阅读', 'FluentRead'), ICON_BRAND_32);
            if (typeof popup.ItemProgress === 'function') {
                const progress = new popup.ItemProgress(null, message);
                progress.setProgress?.(100);
            } else if (typeof popup.addDescription === 'function') {
                popup.addDescription(message);
            }
            popup.show();
            popup.startCloseTimer(4000);
            let scoped = notificationsByWindow.get(win);
            if (!scoped) {
                scoped = new Map();
                notificationsByWindow.set(win, scoped);
            }
            const timer = setTimeout(() => {
                scoped?.delete(popup);
                if (scoped && scoped.size === 0) notificationsByWindow.delete(win);
            }, 4500);
            scoped.set(popup, timer);
        } catch (error) {
            logError('notify', error);
        }
    };

    const clearNotifications = (targetWindow?: any) => {
        const clearBucket = (win: any, bucket: Map<any, ReturnType<typeof setTimeout>>) => {
            for (const [popup, timer] of bucket) {
                clearTimeout(timer);
                try {popup.close?.();} catch (error) {logError('clearNotifications.close', error);}
            }
            bucket.clear();
            notificationsByWindow.delete(win);
        };
        if (targetWindow !== undefined) {
            const bucket = notificationsByWindow.get(targetWindow);
            if (bucket) clearBucket(targetWindow, bucket);
            return;
        }
        for (const [win, bucket] of [...notificationsByWindow.entries()]) clearBucket(win, bucket);
    };

    const closeProgressTracker = () => {
        if (!progressTracker) return;
        try {progressTracker.popup?.startCloseTimer?.(2200);} catch { /* ignore */ }
        progressTracker = undefined;
    };

    const syncLiveProgressUI = () => {
        const tasks = runnerBridge?.tasks ?? [];
        const activeCount = tasks.filter(task => task.state === 'running' || task.state === 'queued').length;
        for (const btn of [...toolbarButtons]) {
            try {
                if (!btn.isConnected) {toolbarButtons.delete(btn); continue;}
                if (activeCount > 0) btn.setAttribute('data-fr-active', String(activeCount));
                else btn.removeAttribute('data-fr-active');
            } catch {
                toolbarButtons.delete(btn);
            }
        }
        for (const entry of [...readerCleanups]) {
            try {
                if (!entry.node.isConnected) {
                    try {entry.cleanup();} catch { /* ignore */ }
                    readerCleanups.delete(entry);
                    continue;
                }
                entry.refresh?.();
            } catch {
                readerCleanups.delete(entry);
            }
        }
        try {
            lastItemPaneRefresh?.();
        } catch (error) {
            logError('syncLiveProgressUI.itemPane', error);
        }

        // 在后台静默翻译时同步 Zotero 原生右下角进度浮窗
        const running = tasks.find(task => task.state === 'running');
        if (running && zotero?.ProgressWindow) {
            const pct = running.total > 0 ? Math.min(99, Math.max(1, Math.round((running.completed / running.total) * 100))) : 5;
            if (!progressTracker || progressTracker.taskID !== running.id) {
                closeProgressTracker();
                const win = zotero?.getMainWindow?.();
                if (win) {
                    try {
                        const popup = new zotero.ProgressWindow({window: win, closeOnClick: false});
                        popup.changeHeadline(label('流畅阅读 · 后台翻译', 'FluentRead · Translating'), ICON_BRAND_32);
                        const itemProgress = typeof popup.ItemProgress === 'function'
                            ? new popup.ItemProgress(null, `${running.title}`)
                            : undefined;
                        itemProgress?.setProgress?.(pct);
                        popup.show();
                        progressTracker = {taskID: running.id, popup, itemProgress};
                    } catch { /* ignore progress popup errors */ }
                }
            } else {
                try {
                    progressTracker.itemProgress?.setProgress?.(pct);
                    progressTracker.itemProgress?.setText?.(`${running.title} · ${running.phase}`);
                } catch {
                    closeProgressTracker();
                }
            }
        } else if (progressTracker) {
            const finished = tasks.find(task => task.id === progressTracker!.taskID);
            try {
                if (finished?.state === 'completed') {
                    progressTracker.itemProgress?.setProgress?.(100);
                    progressTracker.itemProgress?.setText?.(`${finished.title} · ${label('翻译完成', 'Completed')}`);
                } else if (finished?.state === 'failed') {
                    progressTracker.itemProgress?.setText?.(`${finished.title} · ${label('翻译失败', 'Failed')}`);
                } else if (finished?.state === 'canceled') {
                    progressTracker.itemProgress?.setText?.(`${finished.title} · ${label('已取消', 'Canceled')}`);
                } else if (finished?.state === 'paused') {
                    progressTracker.itemProgress?.setText?.(`${finished.title} · ${label('已暂停', 'Paused')}`);
                }
            } catch { /* ignore */ }
            closeProgressTracker();
        }
    };

    const syncReaderAssistSettings = (next: TranslationSettings) => {
        for (const [doc, assist] of [...readerAssists.entries()]) {
            let dead = false;
            try {
                dead = !doc.defaultView || doc.defaultView.closed;
            } catch {
                dead = true;
            }
            if (dead) {
                try {assist.dispose();} catch { /* ignore */ }
                readerAssists.delete(doc);
                continue;
            }
            try {
                assist.update({
                    hoverSentenceHighlight: Boolean(next.hoverSentenceHighlight),
                    informationHighlight: Boolean(next.informationHighlight),
                    informationHighlightDensity: next.informationHighlightDensity ?? 'medium',
                    informationHighlightColor: next.informationHighlightColor ?? 'rose',
                    informationHighlightStyle: next.informationHighlightStyle ?? 'heatmap',
                    readingRuler: Boolean(next.readingRuler),
                    dark: Boolean(doc.defaultView?.matchMedia?.('(prefers-color-scheme: dark)')?.matches),
                });
            } catch {
                try {assist.dispose();} catch { /* ignore */ }
                readerAssists.delete(doc);
            }
        }
        for (const entry of [...readerCleanups]) {
            try {
                if (entry.node.isConnected) entry.refresh?.();
            } catch {
                readerCleanups.delete(entry);
            }
        }
        try {lastItemPaneRefresh?.();} catch { /* ignore */ }
    };

    const updateSettingsPatch = async (patch: Partial<TranslationSettings>) => {
        if (!host || disposed) return;
        const next = normalizeSettings({...currentSettings, ...patch});
        currentSettings = next;
        syncReaderAssistSettings(next);
        await host.saveSettings(next);
    };

    const resolveInlineSettings = (options?: Pick<SelectionTranslateOptions, 'sourceLanguage' | 'targetLanguage'>): TranslationSettings => ({
        ...currentSettings,
        ...(options?.sourceLanguage ? {sourceLanguage: options.sourceLanguage} : {}),
        ...(options?.targetLanguage ? {targetLanguage: options.targetLanguage} : {}),
    });

    const peekInlineTranslation = (
        text: string,
        options?: Pick<SelectionTranslateOptions, 'sourceLanguage' | 'targetLanguage'>,
    ): string | undefined => {
        const fromRunner = runnerBridge?.peekTranslation?.(text, options);
        if (fromRunner) return fromRunner;
        return inlineTextCache.peekText(text, resolveInlineSettings(options));
    };

    /** 轻量内联文字翻译（划词、标题/摘要）：优先走后台 runner 持久缓存，回退本地 LRU 缓存与原生执行器，零弹窗、零 PDF.js 开销。 */
    const translateInlineText = async (
        text: string,
        signal?: AbortSignal,
        options?: SelectionTranslateOptions,
    ): Promise<string> => {
        const activeSignal = signal ?? new AbortController().signal;
        if (runnerBridge?.translateSelection) {
            return await runnerBridge.translateSelection(text, activeSignal, options);
        }
        const snapshot = resolveInlineSettings(options);
        if (options?.bypassCache) {
            const result = await createZoteroTranslator(snapshot).selection(text, activeSignal);
            inlineTextCache.set(translationCacheKey(text, snapshot), result);
            return result;
        }
        return await inlineTextCache.getOrTranslate(
            text,
            snapshot,
            innerSignal => createZoteroTranslator(snapshot).selection(text, innerSignal),
            activeSignal,
        );
    };

    const saveInlineSelectionNote = async (attachmentID: number, text: string, translated: string, page?: number) => {
        if (!host || disposed) return;
        const controller = new AbortController();
        const meta = host.readAttachmentMeta
            ? await host.readAttachmentMeta(attachmentID, controller.signal)
            : await host.readAttachment(attachmentID, controller.signal, 'selection');
        const source = {...meta, bytes: new Uint8Array(), fingerprint: ''};
        const hasPage = Number.isSafeInteger(page) && page! > 0;
        const link = hasPage
            ? (source.sourceURI
                ? `<a href="${escapeNoteHtml(`${source.sourceURI}?page=${page}`)}">${label(`查看原文 · 第 ${page} 页`, `View source · Page ${page}`)}</a>`
                : label(`第 ${page} 页`, `Page ${page}`))
            : (source.sourceURI ? `<a href="${escapeNoteHtml(source.sourceURI)}">${label('查看原文', 'View source')}</a>` : '');
        const html = `<div><h3>${label('划词翻译', 'Selection Translation')} · ${escapeNoteHtml(source.title)}</h3>`
            + `${link ? `<p>${link}</p>` : ''}`
            + `<blockquote><p>${escapeNoteHtml(text).replace(/\n/gu, '<br/>')}</p></blockquote>`
            + `<p>${escapeNoteHtml(translated).replace(/\n/gu, '<br/>')}</p></div>`;
        const now = Date.now();
        const id = `fr-sel-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        const task: TranslationTask = {
            id,
            attachmentID: source.id,
            libraryID: source.libraryID,
            attachmentKey: source.key,
            title: source.title,
            state: 'completed',
            phase: label('划词翻译', 'Selection translation'),
            createdAt: now,
            updatedAt: now,
            settings: taskSettings(currentSettings),
            translations: [translated],
            completed: 1,
            total: 1,
        };
        await host.saveNote(source, task, html, controller.signal);
        notify(label('已保存双语划词笔记', 'Saved bilingual selection note'));
    };

    const canUseBackgroundRunner = (win?: any): boolean => {
        const targetWin = win || zotero?.getMainWindow?.();
        const doc = targetWin?.document;
        return Boolean(
            doc
            && (typeof (doc as any).createXULElement === 'function' || typeof doc.createElementNS === 'function')
            && ((typeof targetWin?.location?.href === 'string' && targetWin.location.href.startsWith('chrome://'))
                || targetWin?.__fluentreadAllowRunner === true),
        );
    };

    /** 启动或获取隐藏后台 runner 帧中的单例任务队列，确保后台无弹窗运行。 */
    const ensureBackgroundRunner = async (preferredWin?: any): Promise<LiveQueueBridge | undefined> => {
        if (disposed || !host) return undefined;
        if (runnerBridge) return runnerBridge;
        if (runnerBootPromise) return runnerBootPromise;

        const win = preferredWin || zotero?.getMainWindow?.();
        const doc = win?.document;
        if (!canUseBackgroundRunner(win)) return undefined;

        runnerBootPromise = new Promise<LiveQueueBridge | undefined>(resolve => {
            let settled = false;
            const finish = (value: LiveQueueBridge | undefined) => {
                if (settled) return;
                settled = true;
                resolve(value);
            };
            const timeout = setTimeout(() => finish(undefined), 3500);
            try {
                const isXul = typeof (doc as any).createXULElement === 'function';
                const frame: any = isXul
                    ? (doc as any).createXULElement('browser')
                    : doc.createElementNS('http://www.w3.org/1999/xhtml', 'iframe');
                frame.id = 'fluentread-zotero-bg-runner';
                if (isXul) {
                    frame.setAttribute('type', 'content');
                    frame.setAttribute('disableglobalhistory', 'true');
                    frame.setAttribute('maychangeremoteness', 'true');
                }
                frame.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;pointer-events:none;border:0;';
                const tryStart = () => {
                    const runnerApi = frame.contentWindow?.FluentReadRunner;
                    if (!runnerApi || typeof runnerApi.start !== 'function' || disposed || !host) {
                        return false;
                    }
                    clearTimeout(timeout);
                    void runnerApi.start({host, locale: host.locale || currentLocale()}).then((handle: {bridge: LiveQueueBridge; dispose(): Promise<void>}) => {
                        if (disposed) {
                            void handle.dispose().catch(() => undefined);
                            finish(undefined);
                            return;
                        }
                        runnerBridge = handle.bridge;
                        runnerDispose = handle.dispose;
                        runnerQueueUnsub = runnerBridge.subscribe(() => syncLiveProgressUI());
                        syncLiveProgressUI();
                        finish(runnerBridge);
                    }).catch((error: unknown) => {
                        logError('runner.start', error);
                        finish(undefined);
                    });
                    return true;
                };
                frame.addEventListener('load', () => {
                    if (!tryStart()) {
                        setTimeout(() => {if (!settled && !tryStart()) finish(undefined);}, 150);
                    }
                }, true);
                frame.setAttribute('src', RUNNER_URL);
                (doc.documentElement ?? doc.body)?.appendChild(frame);
                runnerIframe = frame;
            } catch (error) {
                clearTimeout(timeout);
                logError('runner.mount', error);
                finish(undefined);
            }
        }).finally(() => {
            runnerBootPromise = undefined;
        });
        return runnerBootPromise;
    };

    const openWorkspaceDialog = (options: WorkspaceOptions = {}) => {
        if (disposed || !host) return;
        if (workspace && !workspace.closed) {
            if (workspace.FluentReadWorkspace) workspace.FluentReadWorkspace.receive(options);
            else (workspace.FluentReadWorkspacePending ||= []).push(options);
            workspace.focus();
            return;
        }
        const win = zotero?.getMainWindow?.();
        if (!win) return;
        const opened = win.openDialog(
            WORKSPACE_URL,
            'fluentread-zotero',
            'chrome,dialog=no,centerscreen,resizable,width=420,height=620',
            {host, bridge: runnerBridge, locale: host.locale || currentLocale(), ...options},
        );
        workspace = opened;
        const onUnload = (event?: any) => {
            if (workspace !== opened) return;
            const href = String(opened.location?.href || '');
            if (!opened.closed && href && href !== WORKSPACE_URL) return;
            if (!opened.closed && event?.target && opened.document && event.target !== opened.document) return;
            workspace = undefined;
            workspaceUnloadCleanup?.();
            workspaceUnloadCleanup = undefined;
        };
        opened.addEventListener?.('unload', onUnload);
        workspaceUnloadCleanup = () => {
            opened.removeEventListener?.('unload', onUnload);
        };
    };

    const showWorkspace = (options: WorkspaceOptions = {}) => {
        if (disposed || !host) return;
        if (workspace && !workspace.closed) {
            openWorkspaceDialog(options);
            return;
        }
        if (!runnerBridge && canUseBackgroundRunner()) {
            void ensureBackgroundRunner().then(() => {
                if (!disposed) openWorkspaceDialog(options);
            });
            return;
        }
        openWorkspaceDialog(options);
    };

    const openNativePreferences = () => {
        if (registeredPrefPaneID && typeof zotero?.Utilities?.Internal?.openPreferences === 'function') {
            zotero.Utilities.Internal.openPreferences(registeredPrefPaneID);
            return;
        }
        if (host?.openPreferences) {
            void host.openPreferences();
            return;
        }
        showWorkspace();
    };

    const enqueueInBackground = async (attachments: AttachmentRef[], outputOverride?: 'bilingual' | 'translated', win?: any) => {
        if (disposed || !host) return;
        const bridge = await ensureBackgroundRunner();
        if (bridge) {
            const targetOutput = outputOverride ?? currentSettings.output;
            const allAlreadyQueued = attachments.length > 0 && attachments.every(att => {
                const task = bridge.getTaskForAttachment(att.id);
                return Boolean(
                    task
                    && (task.state === 'running' || task.state === 'queued' || task.state === 'paused')
                    && task.settings.output === targetOutput,
                );
            });
            if (allAlreadyQueued) {
                showWorkspace();
                return;
            }
            const added = await bridge.enqueue(attachments, outputOverride ? {output: outputOverride} : undefined);
            syncLiveProgressUI();
            if (added > 0) {
                notify(label(`已加入 ${added} 篇文献，正在后台翻译`, `Queued ${added} PDF(s) for background translation`), win);
            } else {
                showWorkspace();
            }
            return;
        }
        // 无后台帧环境（例如纯测试或极简宿主）安全回退到紧凑任务窗口。
        showWorkspace({initialSelection: true, attachments});
    };

    const hasTranslatablePDF = (win?: any): boolean => {
        const selected = win?.ZoteroPane?.getSelectedItems?.();
        if (!Array.isArray(selected) || !selected.length) return false;
        return selected.some((entry: any) => {
            if (!entry || entry.deleted) return false;
            if (entry.isPDFAttachment?.()) return !isGeneratedAttachment(entry);
            if (entry.isRegularItem?.()) {
                const ids = entry.getAttachments?.();
                if (!Array.isArray(ids) || !ids.length) return false;
                return ids.some((id: number) => {
                    const child = zotero.Items?.get?.(id);
                    if (child === false) return true;
                    return Boolean(child && !child.deleted && child.isPDFAttachment?.() && !isGeneratedAttachment(child));
                });
            }
            return false;
        });
    };

    const triggerTranslateSelected = (win?: any, outputOverride?: 'bilingual' | 'translated') => {
        if (!host) return;
        void host.selectedAttachments(win?.ZoteroPane).then(attachments => {
            if (!attachments.length) {
                notify(label('请先选择带本地 PDF 附件的文献', 'Select an item with a local PDF attachment first'), win);
                return;
            }
            return enqueueInBackground(attachments, outputOverride, win);
        }).catch(error => {
            logError('selectedAttachments', error);
            notify(label('无法读取所选 PDF，请重新选择文献。', 'Unable to read the selected PDFs. Please select them again.'), win);
        });
    };

    const triggerOpenExistingTranslation = (win?: any) => {
        if (!host?.findRelatedAttachment) return;
        void host.selectedAttachments(win?.ZoteroPane).then(async attachments => {
            for (const att of attachments) {
                const rel = await host!.findRelatedAttachment!(att.id);
                if (rel.outputAttachmentID) {
                    await host!.openAttachment(rel.outputAttachmentID);
                    return;
                }
            }
            notify(label('所选文献暂无已生成的译文 PDF', 'No translated PDF found for the selected item'), win);
        }).catch(error => logError('openExistingTranslation', error));
    };

    const hasSelectedSummaryItem = (win?: any): boolean => {
        const selected = win?.ZoteroPane?.getSelectedItems?.();
        if (!Array.isArray(selected) || !selected.length) return false;
        return selected.some((entry: any) => Boolean(entry && !entry.deleted && (entry.isRegularItem?.() || entry.isPDFAttachment?.())));
    };

    const triggerTranslateTitleAndAbstract = async (win?: any) => {
        if (!host?.getItemSummary || disposed) return;
        const selected = win?.ZoteroPane?.getSelectedItems?.();
        const first = Array.isArray(selected)
            ? selected.find((entry: any) => entry && !entry.deleted && (entry.isRegularItem?.() || entry.isPDFAttachment?.()))
            : undefined;
        if (!first) {
            notify(label('请先选择一篇文献', 'Select an item first'), win);
            return;
        }
        try {
            const summary = await host.getItemSummary(first.id);
            if (disposed) return;
            if (!summary || (!summary.title && !summary.abstractNote)) {
                notify(label('所选文献没有可翻译的标题或摘要', 'Selected item has no title or abstract to translate'), win);
                return;
            }
            const [translatedTitle, translatedAbstract] = await Promise.all([
                summary.title ? translateInlineText(summary.title) : Promise.resolve(undefined),
                summary.abstractNote ? translateInlineText(summary.abstractNote) : Promise.resolve(undefined),
            ]);
            if (disposed) return;
            try {lastItemPaneRefresh?.();} catch { /* ignore */ }
            const previewRaw = (translatedTitle || translatedAbstract || '').replace(/\s+/gu, ' ').trim();
            const previewChars = [...previewRaw];
            const preview = previewChars.length > 42 ? `${previewChars.slice(0, 41).join('')}…` : previewRaw;
            notify(
                preview
                    ? label(`已翻译标题与摘要：${preview}`, `Translated title & abstract: ${preview}`)
                    : label('已完成标题与摘要翻译（可在右侧信息栏查看）', 'Title & abstract translated (open right Item Pane to view)'),
                win,
            );
        } catch (error) {
            logError('translateTitleAndAbstract', error);
            notify(label('标题与摘要翻译失败，请稍后重试', 'Failed to translate title & abstract; please retry'), win);
        }
    };

    const pruneDisconnectedReaderEntries = () => {
        for (const entry of [...readerCleanups]) {
            let dead = false;
            try {
                dead = !entry.node.isConnected;
            } catch {
                dead = true;
            }
            if (dead) {
                try {entry.cleanup();} catch { /* ignore */ }
                readerCleanups.delete(entry);
            }
        }
        for (const [doc, assist] of [...readerAssists.entries()]) {
            let dead = false;
            try {
                dead = !doc.defaultView || doc.defaultView.closed;
            } catch {
                dead = true;
            }
            if (dead) {
                try {assist.dispose();} catch { /* ignore */ }
                readerAssists.delete(doc);
            }
        }
    };

    // 阅读器划词浮层：零弹窗内联翻译
    const selectionListener = (event: any) => {
        if (disposed || !host) return;
        const {reader, doc, params, append} = event;
        const item = zotero.Items?.get?.(reader?.itemID);
        if (!isReadableReaderAttachment(item) || !params?.annotation?.text?.trim()) return;
        const pageIndex = params.annotation.position?.pageIndex;
        const page = Number.isSafeInteger(pageIndex) && pageIndex >= 0 ? pageIndex + 1 : undefined;

        const widget = buildInlineSelectionWidget(doc, reader.itemID, params.annotation.text, page, {
            label,
            getSettings: () => currentSettings,
            peekTranslation: (raw, opts) => peekInlineTranslation(raw, opts),
            translateSelection: (raw, sig, opts) => translateInlineText(raw, sig, opts),
            saveSelectionNote: saveInlineSelectionNote,
            appendGlossary: async (source, target) => {
                const merged = appendGlossaryEntry(currentSettings.glossary, source, target);
                if (merged.added) {
                    await updateSettingsPatch({glossary: merged.glossary});
                }
                return {added: merged.added};
            },
            copyText: copyTextSafe,
            onSelectionStateChange: snapshot => {
                lastSelection = snapshot;
                lastItemPaneRefresh?.();
            },
            openWorkspaceSelection: (attachmentID, text, p) => {
                showWorkspace({selection: {attachmentID, text, page: p}, autoTranslate: true});
            },
        });
        pruneDisconnectedReaderEntries();
        append(widget.element);
        readerCleanups.add({node: widget.element, cleanup: widget.cleanup});
    };

    // 阅读器顶部工具栏：纯图标双按钮 + 阅读辅助挂载
    const toolbarListener = (event: any) => {
        if (disposed || !host) return;
        const {reader, doc, append} = event;
        const item = zotero.Items?.get?.(reader?.itemID);
        if (!item || item.deleted || !item.isPDFAttachment?.()) return;
        const generated = isGeneratedAttachment(item);
        const bilingualPdf = isBilingualGeneratedAttachment(item);

        // 将阅读辅助（智能高亮、双语逐句悬停高亮、阅读焦点尺）挂入该 PDF 阅读器文档，并传入 Zotero reader 实例以定位嵌套 PDF.js iframe
        if (!readerAssists.has(doc)) {
            const assist = attachPdfReaderAssist(doc, {
                hoverSentenceHighlight: Boolean(currentSettings.hoverSentenceHighlight),
                informationHighlight: Boolean(currentSettings.informationHighlight),
                informationHighlightDensity: currentSettings.informationHighlightDensity ?? 'medium',
                informationHighlightColor: currentSettings.informationHighlightColor ?? 'rose',
                informationHighlightStyle: currentSettings.informationHighlightStyle ?? 'heatmap',
                readingRuler: Boolean(currentSettings.readingRuler),
                isBilingualPdf: bilingualPdf,
                dark: Boolean(doc.defaultView?.matchMedia?.('(prefers-color-scheme: dark)')?.matches),
            }, reader);
            readerAssists.set(doc, assist);
        }

        const controls = buildReaderToolbarControls(doc, item.id, generated, {
            label,
            getSettings: () => currentSettings,
            updateSettings: updateSettingsPatch,
            getTaskForAttachment: id => runnerBridge?.getTaskForAttachment(id),
            findRelation: id => host?.findRelatedAttachment ? host.findRelatedAttachment(id) : Promise.resolve({isGenerated: generated}),
            onTranslateClick: (attachmentID, relation, task) => {
                if (task && (task.state === 'running' || task.state === 'queued' || task.state === 'paused' || task.state === 'failed')) {
                    showWorkspace();
                    return;
                }
                if (relation.isGenerated && relation.sourceAttachmentID) {
                    void host?.openSource(relation.sourceAttachmentID);
                    return;
                }
                const readyOutput = relation.outputAttachmentID ?? task?.outputAttachmentID;
                if (readyOutput) {
                    void host?.openAttachment(readyOutput);
                    return;
                }
                void (async () => {
                    let parent: any;
                    let siblingPdfCount: number | undefined;
                    if (item.parentID) {
                        parent = zotero.Items?.get?.(item.parentID)
                            || await zotero.Items?.getAsync?.(item.parentID).catch(() => undefined);
                        if (parent && !parent.deleted && typeof parent.getAttachments === 'function') {
                            const ids: number[] = parent.getAttachments() || [];
                            const loaded = ids.length
                                ? (await zotero.Items?.getAsync?.(ids).catch(() => undefined)
                                    ?? ids.map((id: number) => zotero.Items?.get?.(id)))
                                : [];
                            if (Array.isArray(loaded)) {
                                siblingPdfCount = loaded.filter((c: any) => c && !c.deleted && c.isPDFAttachment?.() && !isGeneratedAttachment(c)).length;
                            }
                        }
                    }
                    await enqueueInBackground([{
                        id: item.id,
                        libraryID: item.libraryID,
                        key: item.key,
                        title: resolveAttachmentDisplayTitle(item, parent, siblingPdfCount) || `PDF #${attachmentID}`,
                    }]);
                })();
            },
            openQueue: () => showWorkspace(),
            openPreferences: openNativePreferences,
        });
        pruneDisconnectedReaderEntries();
        for (const btn of controls.buttons) append(btn);
        readerCleanups.add({node: controls.buttons[0], refresh: controls.refresh, cleanup: controls.cleanup});
    };

    // 注册右侧信息栏（Zotero 7/8/10 ItemPaneManager）
    const registerItemPaneSection = () => {
        if (typeof zotero?.ItemPaneManager?.registerSection !== 'function') return;
        try {
            let renderGeneration = 0;
            let lastCtx: {body: HTMLElement; item: any; tabType?: string} | undefined;
            const doRender = (ctx: {body: HTMLElement; item: any; tabType?: string}) => {
                lastCtx = ctx;
                const gen = ++renderGeneration;
                if (!host || disposed) return;
                void renderNativeItemPane(ctx, {
                    label,
                    getSettings: () => currentSettings,
                    updateReadingAssist: updateSettingsPatch,
                    getTaskForAttachment: id => runnerBridge?.getTaskForAttachment(id),
                    getActiveCount: () => (runnerBridge?.tasks ?? []).filter(t => t.state === 'running' || t.state === 'queued').length,
                    findRelation: id => host!.findRelatedAttachment ? host!.findRelatedAttachment(id) : Promise.resolve({isGenerated: false}),
                    getItemSummary: id => host!.getItemSummary ? host!.getItemSummary(id) : Promise.resolve(undefined),
                    translatePDF: async (attachmentID, output) => {
                        const meta = host!.readAttachmentMeta
                            ? await host!.readAttachmentMeta(attachmentID, new AbortController().signal)
                            : undefined;
                        if (meta) {
                            await enqueueInBackground([{id: meta.id, libraryID: meta.libraryID, key: meta.key, title: meta.title}], output);
                        }
                    },
                    openAttachment: id => host!.openAttachment(id),
                    pauseTask: id => runnerBridge ? runnerBridge.pause(id) : Promise.resolve(),
                    resumeTask: id => runnerBridge ? runnerBridge.resume(id) : Promise.resolve(),
                    cancelTask: id => runnerBridge ? runnerBridge.cancel(id) : Promise.resolve(),
                    saveBilingualNote: id => runnerBridge ? runnerBridge.saveBilingualNote(id) : Promise.resolve(),
                    saveItemNote: host?.saveItemNote
                        ? async (itemID, html, tag) => {
                            const id = await host!.saveItemNote!(itemID, html, tag);
                            notify(label('已保存双语标题与摘要笔记', 'Saved bilingual title & abstract note'));
                            return id;
                        }
                        : undefined,
                    peekTranslation: (raw, opts) => peekInlineTranslation(raw, opts),
                    translateText: (raw, opts) => translateInlineText(raw, undefined, opts),
                    getLastSelection: () => lastSelection,
                    copyText: copyTextSafe,
                    openQueue: () => showWorkspace(),
                    openPreferences: openNativePreferences,
                }, () => disposed || gen !== renderGeneration || !ctx.body.isConnected);
            };
            lastItemPaneRefresh = () => {
                if (lastCtx && lastCtx.body.isConnected) doRender(lastCtx);
            };
            const id = zotero.ItemPaneManager.registerSection({
                paneID: 'fluentread-zotero-item-pane',
                pluginID,
                header: {
                    l10nID: 'fluentread-pane-header',
                    label: label('流畅阅读', 'FluentRead'),
                    icon: ICON_MONO_16,
                },
                sidenav: {
                    l10nID: 'fluentread-pane-sidenav',
                    icon: ICON_MONO_20,
                },
                onItemChange: ({item, setEnabled}: any) => {
                    const visible = Boolean(item && !item.deleted && (item.isRegularItem?.() || item.isPDFAttachment?.()));
                    setEnabled?.(visible);
                    return true;
                },
                onRender: ({body, item, tabType}: any) => {
                    doRender({body, item, tabType});
                },
                onDestroy: () => {
                    lastCtx = undefined;
                },
            });
            registeredSectionID = typeof id === 'string' ? id : 'fluentread-zotero-item-pane';
        } catch (error) {
            logError('ItemPaneManager.registerSection', error);
        }
    };

    // 注册 Zotero 原生偏好设置页（PreferencePanes）：通过 XUL 包装 HTML5 iframe 加载，避免 XUL 命名空间破坏 Vue DOM 与脚本执行时机错位
    const registerPreferencePane = () => {
        if (typeof zotero?.PreferencePanes?.register !== 'function') return;
        try {
            const paneID = zotero.PreferencePanes.register({
                pluginID,
                src: pluginRootURI ? `${pluginRootURI}content/preferences.xhtml` : PREF_PANE_URL,
                label: label('流畅阅读', 'FluentRead'),
                image: ICON_BRAND_48,
            });
            registeredPrefPaneID = typeof paneID === 'string' ? paneID : 'fluentread-prefpane';
        } catch (error) {
            logError('PreferencePanes.register', error);
        }
    };

    // 注册可选文献树翻译状态列（ItemTreeManager）
    const registerItemTreeColumn = () => {
        if (typeof zotero?.ItemTreeManager?.registerColumn !== 'function') return;
        try {
            const result = zotero.ItemTreeManager.registerColumn({
                dataKey: 'fluentreadStatus',
                label: label('流畅阅读', 'FluentRead'),
                pluginID,
                iconPath: ICON_MONO_16,
                width: 28,
                fixedWidth: true,
                defaultIn: [],
                dataProvider: (item: any) => {
                    if (!item || item.deleted) return '';
                    if (item.isPDFAttachment?.()) {
                        if (isGeneratedAttachment(item)) return 'output';
                        const task = runnerBridge?.getTaskForAttachment(item.id);
                        if (task && (task.state === 'running' || task.state === 'queued')) return 'running';
                        return '';
                    }
                    if (item.isRegularItem?.()) {
                        const ids: number[] = item.getAttachments?.() || [];
                        let hasOutput = false;
                        for (const id of ids) {
                            const att = zotero.Items?.get?.(id);
                            if (att && !att.deleted && att.isPDFAttachment?.() && isGeneratedAttachment(att)) {
                                hasOutput = true;
                            }
                            const task = runnerBridge?.getTaskForAttachment(id);
                            if (task && (task.state === 'running' || task.state === 'queued')) return 'running';
                        }
                        return hasOutput ? 'ready' : '';
                    }
                    return '';
                },
                renderCell: (_index: number, data: string, _col: any, _isFirst: boolean, doc: Document) => {
                    const span = doc.createElement('span');
                    span.className = 'cell fluentread-status-cell';
                    span.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;width:100%;';
                    if (data === 'ready' || data === 'output') {
                        span.textContent = '●';
                        span.style.color = '#24b47e';
                        span.title = label('已有 FluentRead 译文 PDF', 'Translated with FluentRead');
                    } else if (data === 'running') {
                        span.textContent = '◐';
                        span.style.color = '#ef4776';
                        span.title = label('正在后台翻译', 'Translating in background');
                    }
                    return span;
                },
            });
            Promise.resolve(result).then(id => {
                if (typeof id === 'string') registeredColumnID = id;
            }).catch(() => undefined);
        } catch (error) {
            logError('ItemTreeManager.registerColumn', error);
        }
    };

    const registerMenusWithManager = (): boolean => {
        const register = (config: Record<string, unknown>): boolean => {
            try {
                const returned = zotero.MenuManager.registerMenu(config);
                if (returned === false || returned === null || returned === '') return false;
                if (typeof returned === 'string') {
                    registeredMenuIDs.push(returned);
                    return true;
                }
                if (typeof config.menuID === 'string') {
                    registeredMenuIDs.push(config.menuID);
                    return true;
                }
                return false;
            } catch (error) {
                logError('MenuManager.registerMenu', error);
                return false;
            }
        };
        const ensureMenuLabel = (context: any, text: string) => {
            try {
                const elem = context?.menuElem;
                if (elem && !elem.getAttribute?.('label')) elem.setAttribute?.('label', text);
            } catch { /* ignore */ }
        };
        const rootText = label('流畅阅读', 'FluentRead');
        const biText = label('翻译为双语 PDF', 'Translate to Bilingual PDF');
        const monoText = label('翻译为仅译文 PDF', 'Translate to Translation-Only PDF');
        const openText = label('打开已译 PDF', 'Open Translated PDF');
        const abstractText = label('翻译标题与摘要', 'Translate Title & Abstract');
        const queueText = label('翻译任务队列', 'Task Queue');
        const prefsText = label('翻译设置…', 'Preferences…');
        const toolsText = label('流畅阅读 · 任务队列', 'FluentRead · Task Queue');

        const itemRegistered = register({
            menuID: 'fluentread-zotero-item-translate',
            pluginID,
            target: 'main/library/item',
            menus: [{
                menuType: 'submenu',
                l10nID: 'fluentread-menu-root',
                label: rootText,
                icon: ICON_BRAND_16,
                onShowing: (_event: any, context: any) => {
                    ensureMenuLabel(context, rootText);
                    context?.setVisible?.(true);
                    context?.setEnabled?.(true);
                },
                menus: [
                    {
                        menuType: 'menuitem',
                        l10nID: 'fluentread-menu-bilingual',
                        label: biText,
                        icon: ICON_BRAND_16,
                        onShowing: (_event: any, context: any) => {
                            ensureMenuLabel(context, biText);
                            const win = context?.menuElem?.ownerGlobal || context?.window || zotero.getMainWindow?.();
                            context?.setVisible?.(true);
                            context?.setEnabled?.(hasTranslatablePDF(win));
                        },
                        onCommand: (_event: any, context: any) => {
                            const win = context?.menuElem?.ownerGlobal || context?.window || zotero.getMainWindow?.();
                            triggerTranslateSelected(win, 'bilingual');
                        },
                    },
                    {
                        menuType: 'menuitem',
                        l10nID: 'fluentread-menu-mono',
                        label: monoText,
                        onShowing: (_event: any, context: any) => {
                            ensureMenuLabel(context, monoText);
                            const win = context?.menuElem?.ownerGlobal || context?.window || zotero.getMainWindow?.();
                            context?.setVisible?.(true);
                            context?.setEnabled?.(hasTranslatablePDF(win));
                        },
                        onCommand: (_event: any, context: any) => {
                            const win = context?.menuElem?.ownerGlobal || context?.window || zotero.getMainWindow?.();
                            triggerTranslateSelected(win, 'translated');
                        },
                    },
                    {
                        menuType: 'menuitem',
                        l10nID: 'fluentread-menu-open',
                        label: openText,
                        onShowing: (_event: any, context: any) => {
                            ensureMenuLabel(context, openText);
                            context?.setVisible?.(true);
                        },
                        onCommand: (_event: any, context: any) => {
                            const win = context?.menuElem?.ownerGlobal || context?.window || zotero.getMainWindow?.();
                            triggerOpenExistingTranslation(win);
                        },
                    },
                    {
                        menuType: 'menuitem',
                        l10nID: 'fluentread-menu-abstract',
                        label: abstractText,
                        onShowing: (_event: any, context: any) => {
                            ensureMenuLabel(context, abstractText);
                            const win = context?.menuElem?.ownerGlobal || context?.window || zotero.getMainWindow?.();
                            context?.setVisible?.(true);
                            context?.setEnabled?.(hasSelectedSummaryItem(win));
                        },
                        onCommand: (_event: any, context: any) => {
                            const win = context?.menuElem?.ownerGlobal || context?.window || zotero.getMainWindow?.();
                            void triggerTranslateTitleAndAbstract(win);
                        },
                    },
                    {menuType: 'separator'},
                    {
                        menuType: 'menuitem',
                        l10nID: 'fluentread-menu-queue',
                        label: queueText,
                        onShowing: (_event: any, context: any) => {ensureMenuLabel(context, queueText);},
                        onCommand: () => showWorkspace(),
                    },
                    {
                        menuType: 'menuitem',
                        l10nID: 'fluentread-menu-prefs',
                        label: prefsText,
                        onShowing: (_event: any, context: any) => {ensureMenuLabel(context, prefsText);},
                        onCommand: () => openNativePreferences(),
                    },
                ],
            }],
        });
        const toolsRegistered = register({
            menuID: 'fluentread-zotero-tools-workspace',
            pluginID,
            target: 'main/menubar/tools',
            menus: [{
                menuType: 'menuitem',
                l10nID: 'fluentread-tools-queue',
                label: toolsText,
                icon: ICON_BRAND_16,
                onShowing: (_event: any, context: any) => {ensureMenuLabel(context, toolsText);},
                onCommand: () => {showWorkspace();},
            }],
        });
        if (!itemRegistered || !toolsRegistered || registeredMenuIDs.length !== 2) {
            unregisterMenusFromManager();
            return false;
        }
        return true;
    };

    const unregisterMenusFromManager = () => {
        for (const menuID of registeredMenuIDs.splice(0)) {
            try {zotero.MenuManager?.unregisterMenu?.(menuID);} catch (error) {logError('MenuManager.unregisterMenu', error);}
        }
    };

    const mountMainToolbarButton = (win: any, doc: Document): (() => void) | undefined => {
        const toolbar = doc.getElementById('zotero-items-toolbar') || doc.querySelector('.zotero-items-toolbar');
        if (!toolbar || doc.getElementById('fluentread-zotero-main-toolbar-btn')) return undefined;
        let injectedStyle: Element | undefined;
        if (!doc.getElementById(MAIN_TOOLBAR_STYLE_ID)) {
            const style = doc.createElementNS('http://www.w3.org/1999/xhtml', 'style');
            style.id = MAIN_TOOLBAR_STYLE_ID;
            style.textContent = [
                '#fluentread-zotero-main-toolbar-btn{position:relative;cursor:pointer;}',
                '#fluentread-zotero-main-toolbar-btn .toolbarbutton-icon{width:18px;height:18px;border-radius:4px;}',
                '#fluentread-zotero-main-toolbar-btn[data-fr-active]::after{content:attr(data-fr-active);position:absolute;top:1px;right:1px;min-width:14px;height:14px;padding:0 3px;border-radius:9999px;background:#ef4776;color:#fff;font:600 9.5px/14px system-ui,sans-serif;text-align:center;pointer-events:none;box-shadow:0 0 0 1.5px var(--material-toolbar,#fff);}',
            ].join('');
            (doc.head ?? doc.documentElement)?.appendChild(style);
            injectedStyle = style;
        }
        const isXul = typeof (doc as any).createXULElement === 'function';
        const btn: HTMLElement = isXul
            ? (doc as any).createXULElement('toolbarbutton')
            : doc.createElement('button');
        btn.id = 'fluentread-zotero-main-toolbar-btn';
        btn.className = 'zotero-tb-button fluentread-main-toolbar-btn';
        btn.setAttribute('tooltiptext', label('流畅阅读：点击确认翻译或打开工作台', 'FluentRead: click to confirm translation or open workspace'));
        btn.setAttribute('aria-label', label('流畅阅读翻译', 'Translate with FluentRead'));
        if (isXul) {
            // XUL toolbarbutton 通过原生 image 属性驱动内部 .toolbarbutton-icon，避免被 Shadow DOM 吞掉子元素。
            btn.setAttribute('image', ICON_BRAND_32);
        } else {
            btn.style.cssText = 'position:relative;display:inline-flex;align-items:center;justify-content:center;padding:3px 5px;border:0;background:transparent;cursor:pointer;';
            const img = doc.createElementNS('http://www.w3.org/1999/xhtml', 'img');
            img.setAttribute('src', ICON_BRAND_32);
            img.setAttribute('width', '18');
            img.setAttribute('height', '18');
            img.setAttribute('alt', '');
            img.style.cssText = 'width:18px;height:18px;border-radius:4px;display:block;pointer-events:none;';
            btn.appendChild(img);
        }
        toolbarButtons.add(btn);

        let toolbarPopup: any;
        if (isXul) {
            try {
                const popup = (doc as any).createXULElement('menupopup');
                popup.id = 'fluentread-zotero-main-toolbar-popup';
                const popupHost = doc.getElementById('mainPopupSet') || doc.documentElement;
                popupHost?.appendChild(popup);
                toolbarPopup = popup;
            } catch (error) {
                logError('mainToolbar.createPopup', error);
            }
        }

        const truncateTitle = (raw: string, maxChars = 32): string => {
            const compact = String(raw || '').replace(/\s+/gu, ' ').trim() || label('未命名 PDF', 'Untitled PDF');
            const chars = [...compact];
            return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join('')}…` : compact;
        };

        const engineSummary = (): string => formatServiceDisplayName(currentSettings, currentLocale(), {compact: true});

        const layoutSummary = (): string => (
            currentSettings.pdfPresentation === 'readable'
                ? label('重排阅读', 'Readable Layout')
                : label('保持原版式', 'Preserve Layout')
        );

        const targetLanguageSummary = (): string => {
            const code = (currentSettings.targetLanguage || '').trim();
            const matched = translationLanguageOptions.find(opt => opt.value.toLowerCase() === code.toLowerCase());
            if (!matched) return code || 'zh-Hans';
            const parts = matched.label.split('/').map(p => p.trim()).filter(Boolean);
            if (parts.length >= 3) {
                return currentLocale().toLowerCase().startsWith('zh') ? parts[parts.length - 1] : parts[1];
            }
            return parts[0] || matched.label;
        };

        const configSummaryLine = (): string => label(
            `${engineSummary()} · ${layoutSummary()} · 译至${targetLanguageSummary()}`,
            `${engineSummary()} · ${layoutSummary()} · To ${targetLanguageSummary()}`,
        );

        const taskStateText = (state: TranslationTask['state']): string => {
            if (state === 'running') return label('翻译中', 'Translating');
            if (state === 'queued') return label('排队中', 'Queued');
            if (state === 'paused') return label('已暂停', 'Paused');
            if (state === 'failed') return label('翻译失败', 'Failed');
            return label('处理中', 'In Progress');
        };

        let popupRequestGen = 0;

        const handleMainToolbarClick = async () => {
            if (disposed || !host) return;
            if (!toolbarPopup || typeof toolbarPopup.openPopup !== 'function') {
                // 非 XUL 或宿主不支持原生 menupopup 时，打开工作台而不是直接开始翻译。
                showWorkspace();
                return;
            }
            if (toolbarPopup.state === 'open' || toolbarPopup.state === 'showing') {
                try {toolbarPopup.hidePopup?.();} catch { /* ignore */ }
                return;
            }

            const gen = ++popupRequestGen;
            try {
                const attachments = hasTranslatablePDF(win)
                    ? await host.selectedAttachments(win?.ZoteroPane).catch(() => [] as AttachmentRef[])
                    : [];
                if (disposed || gen !== popupRequestGen) return;

                const bridge = runnerBridge ?? await ensureBackgroundRunner(win);
                if (disposed || gen !== popupRequestGen) return;

                const activeCount = (bridge?.tasks ?? []).filter(t => t.state === 'running' || t.state === 'queued').length;
                const existingTask = bridge && attachments.length > 0
                    ? attachments
                        .map(att => bridge.getTaskForAttachment(att.id))
                        .find(task => task && (task.state === 'running' || task.state === 'queued' || task.state === 'paused' || task.state === 'failed'))
                    : undefined;

                let existingRelation: AttachmentRelation | undefined;
                if (!existingTask && attachments.length === 1 && host.findRelatedAttachment) {
                    existingRelation = await host.findRelatedAttachment(attachments[0].id)
                        .catch((): AttachmentRelation => ({isGenerated: false}));
                    if (disposed || gen !== popupRequestGen) return;
                }

                toolbarPopup.replaceChildren?.();
                const addMenuItem = (
                    text: string,
                    opts: {disabled?: boolean; onCommand?: () => void} = {},
                ) => {
                    const item = (doc as any).createXULElement('menuitem');
                    item.setAttribute('label', text);
                    if (opts.disabled) {
                        item.setAttribute('disabled', 'true');
                        item.disabled = true;
                    }
                    if (opts.onCommand) {
                        item.addEventListener('command', () => {
                            opts.onCommand!();
                        });
                    }
                    toolbarPopup.appendChild(item);
                };
                const addSeparator = () => {
                    toolbarPopup.appendChild((doc as any).createXULElement('menuseparator'));
                };
                const appendCommonFooter = () => {
                    addSeparator();
                    addMenuItem(
                        activeCount > 0
                            ? label(`打开流畅阅读工作台（${activeCount} 项进行中）`, `Open FluentRead Workspace (${activeCount} active)`)
                            : label('打开流畅阅读工作台', 'Open FluentRead Workspace'),
                        {onCommand: () => showWorkspace()},
                    );
                    addMenuItem(label('修改翻译设置…', 'Translation Settings…'), {
                        onCommand: () => openNativePreferences(),
                    });
                };

                if (!attachments.length) {
                    addMenuItem(label('请先选中一篇 PDF 文献', 'Select a PDF document first'), {disabled: true});
                    appendCommonFooter();
                } else if (existingTask) {
                    const stateLabel = taskStateText(existingTask.state);
                    const matchedAtt = attachments.find(att => att.id === existingTask.attachmentID);
                    const displayTitle = truncateTitle(matchedAtt?.title || existingTask.title);
                    const headerText = attachments.length === 1
                        ? label(`已选文献：${displayTitle}（${stateLabel}）`, `Selected: ${displayTitle} (${stateLabel})`)
                        : label(`已选 ${attachments.length} 篇文献（${stateLabel}）`, `${attachments.length} documents selected (${stateLabel})`);
                    addMenuItem(headerText, {disabled: true});
                    addSeparator();
                    addMenuItem(label('查看该文献翻译进度', 'View Translation Progress'), {
                        onCommand: () => showWorkspace(),
                    });
                    appendCommonFooter();
                } else if (attachments.length === 1 && existingRelation?.outputAttachmentID) {
                    const outputID = existingRelation.outputAttachmentID;
                    const displayTitle = truncateTitle(attachments[0].title);
                    addMenuItem(
                        label(`已选文献：${displayTitle}（已有译文）`, `Selected: ${displayTitle} (Translated)`),
                        {disabled: true},
                    );
                    addMenuItem(configSummaryLine(), {disabled: true});
                    addSeparator();
                    addMenuItem(label('打开该文献译文 PDF', 'Open Translated PDF'), {
                        onCommand: () => {
                            void host?.openAttachment(outputID).catch(error => {
                                logError('mainToolbar.openAttachment', error);
                                showWorkspace();
                            });
                        },
                    });
                    addMenuItem(label('重新翻译该文献（双语对照 PDF）', 'Retranslate (Bilingual PDF)'), {
                        onCommand: () => {void enqueueInBackground(attachments, 'bilingual', win);},
                    });
                    addMenuItem(label('重新翻译该文献（仅译文 PDF）', 'Retranslate (Translated PDF)'), {
                        onCommand: () => {void enqueueInBackground(attachments, 'translated', win);},
                    });
                    appendCommonFooter();
                } else {
                    const defaultOutput: 'bilingual' | 'translated' = currentSettings.output === 'translated' ? 'translated' : 'bilingual';
                    if (attachments.length === 1) {
                        const displayTitle = truncateTitle(attachments[0].title);
                        addMenuItem(label(`已选文献：${displayTitle}`, `Selected: ${displayTitle}`), {disabled: true});
                        addMenuItem(configSummaryLine(), {disabled: true});
                        addSeparator();
                        if (defaultOutput === 'bilingual') {
                            addMenuItem(label('翻译该文献（双语对照 PDF · 默认）', 'Translate This Document (Bilingual PDF · Default)'), {
                                onCommand: () => {void enqueueInBackground(attachments, 'bilingual', win);},
                            });
                            addMenuItem(label('翻译该文献（仅译文 PDF）', 'Translate This Document (Translated PDF)'), {
                                onCommand: () => {void enqueueInBackground(attachments, 'translated', win);},
                            });
                        } else {
                            addMenuItem(label('翻译该文献（仅译文 PDF · 默认）', 'Translate This Document (Translated PDF · Default)'), {
                                onCommand: () => {void enqueueInBackground(attachments, 'translated', win);},
                            });
                            addMenuItem(label('翻译该文献（双语对照 PDF）', 'Translate This Document (Bilingual PDF)'), {
                                onCommand: () => {void enqueueInBackground(attachments, 'bilingual', win);},
                            });
                        }
                    } else {
                        const firstTitle = truncateTitle(attachments[0].title, 22);
                        addMenuItem(
                            label(`已选 ${attachments.length} 篇文献：${firstTitle} 等`, `${attachments.length} documents selected: ${firstTitle}, …`),
                            {disabled: true},
                        );
                        addMenuItem(configSummaryLine(), {disabled: true});
                        addSeparator();
                        if (defaultOutput === 'bilingual') {
                            addMenuItem(
                                label(`批量翻译这 ${attachments.length} 篇文献（双语对照 PDF · 默认）`, `Translate ${attachments.length} Documents (Bilingual PDF · Default)`),
                                {onCommand: () => {void enqueueInBackground(attachments, 'bilingual', win);}},
                            );
                            addMenuItem(
                                label(`批量翻译这 ${attachments.length} 篇文献（仅译文 PDF）`, `Translate ${attachments.length} Documents (Translated PDF)`),
                                {onCommand: () => {void enqueueInBackground(attachments, 'translated', win);}},
                            );
                        } else {
                            addMenuItem(
                                label(`批量翻译这 ${attachments.length} 篇文献（仅译文 PDF · 默认）`, `Translate ${attachments.length} Documents (Translated PDF · Default)`),
                                {onCommand: () => {void enqueueInBackground(attachments, 'translated', win);}},
                            );
                            addMenuItem(
                                label(`批量翻译这 ${attachments.length} 篇文献（双语对照 PDF）`, `Translate ${attachments.length} Documents (Bilingual PDF)`),
                                {onCommand: () => {void enqueueInBackground(attachments, 'bilingual', win);}},
                            );
                        }
                    }
                    appendCommonFooter();
                }

                toolbarPopup.openPopup(btn, 'after_start', 0, 4, false, false);
            } catch (error) {
                logError('mainToolbar.click', error);
                showWorkspace();
            }
        };

        const onCommand = () => {
            void handleMainToolbarClick();
        };
        const onContext = (event: MouseEvent) => {
            event.preventDefault();
            try {toolbarPopup?.hidePopup?.();} catch { /* ignore */ }
            showWorkspace();
        };
        const onClick = (e: MouseEvent) => {
            if (!isXul) onCommand();
            else if (e.button === 2) onContext(e);
        };
        btn.addEventListener('command', onCommand);
        btn.addEventListener('click', onClick);
        btn.addEventListener('contextmenu', onContext);

        const anchor = doc.getElementById('zotero-tb-note-add') || doc.getElementById('zotero-tb-add');
        if (anchor && anchor.parentNode === toolbar) {
            anchor.after(btn);
        } else {
            toolbar.append(btn);
        }
        syncLiveProgressUI();
        return () => {
            popupRequestGen++;
            toolbarButtons.delete(btn);
            btn.removeEventListener('command', onCommand);
            btn.removeEventListener('click', onClick);
            btn.removeEventListener('contextmenu', onContext);
            btn.remove();
            try {toolbarPopup?.hidePopup?.();} catch { /* ignore */ }
            toolbarPopup?.remove?.();
            injectedStyle?.remove();
        };
    };

    const unloadWindow = ({window: win}: {window: any}) => {
        clearNotifications(win);
        const cleanup = mounted.get(win);
        mounted.delete(win);
        cleanup?.();
        for (const entry of [...readerCleanups]) {
            let shouldDrop = false;
            try {
                const owner = entry.node.ownerDocument?.defaultView;
                shouldDrop = !entry.node.isConnected || Boolean(owner?.closed) || owner?.top === win;
            } catch {
                shouldDrop = true;
            }
            if (shouldDrop) {
                try {entry.cleanup();} catch { /* ignore */ }
                readerCleanups.delete(entry);
            }
        }
        for (const [doc, assist] of [...readerAssists.entries()]) {
            let shouldDrop = false;
            try {
                const owner = doc.defaultView;
                shouldDrop = !owner || Boolean(owner.closed) || owner.top === win;
            } catch {
                shouldDrop = true;
            }
            if (shouldDrop) {
                try {assist.dispose();} catch { /* ignore */ }
                readerAssists.delete(doc);
            }
        }
    };

    const loadWindow = ({window: win}: {window: any}) => {
        if (disposed || !ready || !win || mounted.has(win)) return;
        const doc = win.document;
        if (!doc) return;
        const cleanups: Array<() => void> = [];

        // 注册 Fluent FTL 以便 ItemPaneManager 原生显示标题
        try {
            win.MozXULElement?.insertFTLIfNeeded?.('fluentread.ftl');
        } catch { /* ignore if unavailable */ }

        // 主文献库工具栏图标按钮
        const toolbarCleanup = mountMainToolbarButton(win, doc);
        if (toolbarCleanup) cleanups.push(toolbarCleanup);

        // Zotero 7 XUL 菜单回退
        if (!usingMenuManager) {
            const addMenu = (parentID: string, id: string, text: string, initialSelection: boolean) => {
                const popup = doc.getElementById(parentID);
                if (!popup || doc.getElementById(id)) return;
                const item = doc.createXULElement('menuitem');
                item.id = id;
                item.setAttribute('label', text);
                const run = () => {
                    if (initialSelection) triggerTranslateSelected(win);
                    else showWorkspace();
                };
                item.addEventListener('command', run);
                popup.append(item);
                const update = () => {
                    if (!initialSelection) return;
                    item.disabled = !hasTranslatablePDF(win);
                };
                popup.addEventListener('popupshowing', update);
                cleanups.push(() => {item.removeEventListener('command', run); popup.removeEventListener('popupshowing', update); item.remove();});
            };
            addMenu('zotero-itemmenu', 'fluentread-zotero-translate', label('使用流畅阅读翻译', 'Translate with FluentRead'), true);
            addMenu('menu_ToolsPopup', 'fluentread-zotero-workspace', label('流畅阅读 · 任务队列', 'FluentRead · Task Queue'), false);
        }
        mounted.set(win, () => cleanups.splice(0).forEach(cleanup => cleanup()));
        if (!runnerBridge && !runnerBootPromise && canUseBackgroundRunner(win)) {
            void ensureBackgroundRunner(win);
        }
    };

    return {
        async startup(data: BootstrapData, _reason?: number) {
            if (!zotero) return;
            if (!disposed || starting) return;
            const generation = ++startupGeneration;
            starting = true;
            disposed = false;
            ready = false;
            pluginID = data?.id || 'fluentread@fluentread.app';
            const rawRootURI = typeof data?.rootURI === 'string' ? data.rootURI.trim() : '';
            pluginRootURI = rawRootURI ? (rawRootURI.endsWith('/') ? rawRootURI : `${rawRootURI}/`) : '';
            try {
                if (zotero.initializationPromise) await zotero.initializationPromise;
                if (disposed || generation !== startupGeneration) return;
                if (zotero.uiReadyPromise) await zotero.uiReadyPromise;
                if (disposed || generation !== startupGeneration) return;
                const profileDirectory = environment.Services.dirsvc.get('ProfD', environment.Components.interfaces.nsIFile).path;
                host = createZoteroHost({
                    Zotero: zotero, IOUtils: environment.IOUtils, PathUtils: environment.PathUtils,
                    DOMParser: environment.DOMParser, profileDirectory, notify,
                });
                currentSettings = normalizeSettings(await host.loadSettings().catch(() => defaultSettings));
                if (disposed || generation !== startupGeneration) return;
                unsubscribeSettings = host.subscribeSettings?.(next => {
                    currentSettings = normalizeSettings(next);
                    syncReaderAssistSettings(currentSettings);
                });

                // 向原生偏好页暴露受控运行桥接
                zotero.FluentReadBridge = {
                    host,
                    locale: host.locale || currentLocale(),
                    openQueue: () => showWorkspace(),
                    testConnection: async (settings: TranslationSettings, signal?: AbortSignal) => {
                        const bridge = runnerBridge ?? await ensureBackgroundRunner();
                        if (bridge?.testConnection) return bridge.testConnection(settings, signal);
                        const startedAt = Date.now();
                        try {
                            const sample = await testZoteroTranslationConnection(settings, {}, signal);
                            return {ok: true, sample, latencyMs: Math.max(0, Date.now() - startedAt)};
                        } catch (error) {
                            return {
                                ok: false,
                                latencyMs: Math.max(0, Date.now() - startedAt),
                                error: error instanceof Error ? error.message : String(error),
                            };
                        }
                    },
                    getCacheStats: () => runnerBridge?.getCacheStats?.() ?? {entries: inlineTextCache.size},
                    clearTranslationCache: async () => {
                        inlineTextCache.clear();
                        const clearedRunner = runnerBridge?.clearTranslationCache
                            ? await runnerBridge.clearTranslationCache()
                            : false;
                        const clearedHost = host?.clearTranslationCache
                            ? await host.clearTranslationCache()
                            : false;
                        return Boolean(clearedRunner || clearedHost);
                    },
                };

                ready = true;
                // 先在已打开主窗口注入 fluentread.ftl，确保 MenuManager 与 ItemPaneManager 立即解析全部菜单与分区标签。
                for (const win of zotero.getMainWindows?.() || []) {
                    try {win?.MozXULElement?.insertFTLIfNeeded?.('fluentread.ftl');} catch { /* ignore */ }
                }
                if (typeof zotero.Reader?.registerEventListener === 'function') {
                    zotero.Reader.registerEventListener('renderTextSelectionPopup', selectionListener, pluginID);
                    zotero.Reader.registerEventListener('renderToolbar', toolbarListener, pluginID);
                    readerListenersRegistered = true;
                }
                registerItemPaneSection();
                registerPreferencePane();
                registerItemTreeColumn();
                usingMenuManager = typeof zotero.MenuManager?.registerMenu === 'function' && registerMenusWithManager();
                for (const win of zotero.getMainWindows?.() || []) loadWindow({window: win});
            } finally {
                if (generation === startupGeneration) starting = false;
            }
        },
        async shutdown(_data?: BootstrapData, reason?: number) {
            if (disposed && !starting) return;
            disposed = true;
            ready = false;
            pluginRootURI = '';
            startupGeneration++;
            unsubscribeSettings?.();
            unsubscribeSettings = undefined;
            inlineTextCache.clear();
            closeProgressTracker();
            lastSelection = undefined;
            lastItemPaneRefresh = undefined;
            if (zotero?.FluentReadBridge) {
                try {delete zotero.FluentReadBridge;} catch {zotero.FluentReadBridge = undefined;}
            }
            if (readerListenersRegistered) {
                readerListenersRegistered = false;
                try {zotero.Reader?.unregisterEventListener?.('renderTextSelectionPopup', selectionListener);} catch (error) {logError('Reader.unregisterEventListener.selection', error);}
                try {zotero.Reader?.unregisterEventListener?.('renderToolbar', toolbarListener);} catch (error) {logError('Reader.unregisterEventListener.toolbar', error);}
            }
            if (registeredSectionID) {
                const sectionID = registeredSectionID;
                registeredSectionID = undefined;
                try {zotero.ItemPaneManager?.unregisterSection?.(sectionID);} catch (error) {logError('ItemPaneManager.unregisterSection', error);}
            }
            if (registeredPrefPaneID) {
                const paneID = registeredPrefPaneID;
                registeredPrefPaneID = undefined;
                try {zotero.PreferencePanes?.unregister?.(paneID);} catch (error) {logError('PreferencePanes.unregister', error);}
            }
            if (registeredColumnID) {
                const colID = registeredColumnID;
                registeredColumnID = undefined;
                try {zotero.ItemTreeManager?.unregisterColumn?.(colID);} catch (error) {logError('ItemTreeManager.unregisterColumn', error);}
            }
            if (usingMenuManager) {
                unregisterMenusFromManager();
                usingMenuManager = false;
            }
            if (reason === APP_SHUTDOWN) {
                mounted.clear();
                readerCleanups.clear();
                readerAssists.clear();
                toolbarButtons.clear();
            } else {
                for (const win of [...mounted.keys()]) unloadWindow({window: win});
                for (const entry of [...readerCleanups]) entry.cleanup();
                readerCleanups.clear();
                for (const assist of readerAssists.values()) assist.dispose();
                readerAssists.clear();
                toolbarButtons.clear();
            }
            clearNotifications();

            runnerQueueUnsub?.();
            runnerQueueUnsub = undefined;
            const disposeRunner = runnerDispose;
            runnerDispose = undefined;
            runnerBridge = undefined;
            if (disposeRunner) {
                try {
                    await Promise.race([
                        disposeRunner(),
                        new Promise<void>(resolve => setTimeout(resolve, reason === APP_SHUTDOWN ? APP_SHUTDOWN_DISPOSE_TIMEOUT_MS : DISPOSE_TIMEOUT_MS)),
                    ]);
                } catch (error) {logError('runner.dispose', error);}
            }
            runnerIframe?.remove();
            runnerIframe = undefined;

            workspaceUnloadCleanup?.();
            workspaceUnloadCleanup = undefined;
            const closing = workspace;
            workspace = undefined;
            try {
                if (closing && !closing.closed && typeof closing.FluentReadWorkspace?.dispose === 'function') {
                    let timer: ReturnType<typeof setTimeout> | undefined;
                    const timeoutMs = reason === APP_SHUTDOWN ? APP_SHUTDOWN_DISPOSE_TIMEOUT_MS : DISPOSE_TIMEOUT_MS;
                    try {
                        await Promise.race([
                            Promise.resolve().then(() => closing.FluentReadWorkspace.dispose()),
                            new Promise<void>(resolve => {timer = setTimeout(resolve, timeoutMs);}),
                        ]);
                    } finally {
                        if (timer !== undefined) clearTimeout(timer);
                    }
                }
            } catch (error) {
                logError('workspace.dispose', error);
            } finally {
                if (closing && !closing.closed) {
                    try {closing.close();} catch (error) {logError('workspace.close', error);}
                }
                host = undefined;
            }
        },
        onMainWindowLoad: loadWindow,
        onMainWindowUnload: unloadWindow,
        openWorkspace: showWorkspace,
        openPreferences: openNativePreferences,
        getHost: () => host,
    };
}

let integration: ReturnType<typeof createNativeIntegration> | undefined;
export async function startup(data: BootstrapData, reason?: number): Promise<void> {
    if (typeof (globalThis as any).Zotero === 'undefined') return;
    integration = createNativeIntegration(globalThis as unknown as BootstrapEnvironment);
    await integration.startup(data, reason);
}
export async function shutdown(data?: BootstrapData, reason?: number): Promise<void> {
    const closing = integration;
    integration = undefined;
    await closing?.shutdown(data, reason);
}
export function onMainWindowLoad(data: {window: any}): void {integration?.onMainWindowLoad(data);}
export function onMainWindowUnload(data: {window: any}): void {integration?.onMainWindowUnload(data);}
