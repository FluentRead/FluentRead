/**
 * @file integrations/zotero/native.ts
 * 文件职责：管理 Zotero 插件的生命周期和原生菜单、阅读器入口。
 * 主要内容：兼容冷启动异步初始化、Zotero 8 MenuManager 与 Zotero 7 XUL 菜单回退、阅读器划词与工具栏按钮、分窗口通知及有界停用清理。
 * 模块边界：不请求翻译、不改写原 PDF；原生数据访问统一委托 ZoteroHost，Vue 工作台通过窗口参数取得端口。
 */
import {createZoteroHost, isGeneratedAttachment, type NativeEnvironment} from './platform';
import type {AttachmentSource, ZoteroHost} from './contracts';

const WORKSPACE_URL = 'chrome://fluentread/content/workspace.html';
const APP_SHUTDOWN = 2;
const DISPOSE_TIMEOUT_MS = 2500;
const APP_SHUTDOWN_DISPOSE_TIMEOUT_MS = 1000;

export interface WorkspaceOptions {
    host?: ZoteroHost;
    locale?: string;
    initialSelection?: boolean;
    autoTranslate?: boolean;
    attachments?: Array<Pick<AttachmentSource, 'id' | 'libraryID' | 'key' | 'title'>>;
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

export function createNativeIntegration(environment: BootstrapEnvironment) {
    const zotero = environment?.Zotero;
    const mounted = new Map<any, () => void>();
    const readerButtons = new Set<Element>();
    const notificationsByWindow = new Map<any, Map<any, ReturnType<typeof setTimeout>>>();
    const registeredMenuIDs: string[] = [];
    let host: ZoteroHost | undefined;
    let workspace: any;
    let workspaceUnloadCleanup: (() => void) | undefined;
    let pluginID = 'fluentread@fluentread.app';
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
        } catch { /* 宿主日志接口不可用时不再抛出次生错误。 */ }
    };
    const notify = (message: string, targetWindow?: any) => {
        // 保存成功等状态使用短暂的被动提示；服务文本按纯文本展示，不阻塞工作台。
        const win = targetWindow || zotero?.getMainWindow?.();
        if (!win || !zotero?.ProgressWindow) return;
        try {
            const popup = new zotero.ProgressWindow({window: win, closeOnClick: true});
            popup.changeHeadline(label('流畅阅读', 'FluentRead'));
            if (typeof popup.ItemProgress === 'function') {
                const progress = new popup.ItemProgress(null, message);
                progress.setProgress?.(100);
            } else if (typeof popup.addDescription === 'function') {
                // Zotero ProgressWindow.addDescription 接受纯文本节点，避免二次转义显示 &amp;。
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
    const showWorkspace = (options: WorkspaceOptions = {}) => {
        if (disposed || !host) return;
        if (workspace && !workspace.closed) {
            if (workspace.FluentReadWorkspace) workspace.FluentReadWorkspace.receive(options);
            else (workspace.FluentReadWorkspacePending ||= []).push(options);
            workspace.focus();
            return;
        }
        const win = zotero?.getMainWindow?.();
        if (!win) return;
        const opened = win.openDialog(WORKSPACE_URL, 'fluentread-zotero',
            'chrome,dialog=no,centerscreen,resizable,width=1120,height=800', {host, locale: host.locale || currentLocale(), ...options});
        workspace = opened;
        // Gecko 的 openDialog 会先触发初始 about:blank 的 unload，不能用 {once: true} 误清句柄。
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
                    // Zotero.Items.get 返回 false 表示尚未载入同步缓存，避免对未展开父条目误禁用。
                    if (child === false) return true;
                    return Boolean(child && !child.deleted && child.isPDFAttachment?.() && !isGeneratedAttachment(child));
                });
            }
            return false;
        });
    };
    const triggerTranslateSelected = (win?: any) => {
        if (!host) return;
        void host.selectedAttachments(win?.ZoteroPane).then(attachments => {
            showWorkspace({initialSelection: true, attachments});
        }).catch(error => {
            logError('selectedAttachments', error);
            notify(label('无法读取所选 PDF，请重新选择文献。', 'Unable to read the selected PDFs. Please select them again.'), win);
        });
    };
    const pruneDisconnectedButtons = () => {
        for (const node of readerButtons) if (!node.isConnected) readerButtons.delete(node);
    };
    const selectionListener = (event: any) => {
        if (disposed) return;
        const {reader, doc, params, append} = event;
        const item = zotero.Items?.get?.(reader?.itemID);
        if (!isReadableReaderAttachment(item) || !params?.annotation?.text?.trim()) return;
        const button = doc.createElement('button');
        button.className = 'fluentread-zotero-selection';
        button.type = 'button';
        button.textContent = label('流畅阅读翻译', 'Translate with FluentRead');
        button.style.cssText = 'font:inherit;cursor:pointer;border:1px solid currentColor;border-radius:6px;padding:4px 8px;background:transparent;color:inherit;margin:3px;';
        button.addEventListener('click', () => {
            const pageIndex = params.annotation.position?.pageIndex;
            showWorkspace({
                selection: {
                    attachmentID: reader.itemID,
                    text: params.annotation.text,
                    page: Number.isSafeInteger(pageIndex) && pageIndex >= 0 ? pageIndex + 1 : undefined,
                },
                autoTranslate: true,
            });
        });
        pruneDisconnectedButtons();
        append(button);
        readerButtons.add(button);
    };
    const toolbarListener = (event: any) => {
        if (disposed) return;
        const {reader, doc, append} = event;
        const item = zotero.Items?.get?.(reader?.itemID);
        if (!item || item.deleted || !item.isPDFAttachment?.() || isGeneratedAttachment(item)) return;
        const button = doc.createElement('button');
        button.className = 'toolbar-button fluentread-zotero-toolbar';
        button.type = 'button';
        button.textContent = label('流畅阅读', 'FluentRead');
        const title = label('使用流畅阅读翻译此 PDF', 'Translate this PDF with FluentRead');
        button.title = title;
        button.setAttribute('aria-label', title);
        button.addEventListener('click', () => {
            showWorkspace({
                initialSelection: true,
                attachments: [{
                    id: item.id,
                    libraryID: item.libraryID,
                    key: item.key,
                    title: item.getField?.('title') || item.attachmentFilename || `PDF #${item.id}`,
                }],
            });
        });
        pruneDisconnectedButtons();
        append(button);
        readerButtons.add(button);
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
        const itemRegistered = register({
            menuID: 'fluentread-zotero-item-translate',
            pluginID,
            target: 'main/library/item',
            menus: [{
                menuType: 'menuitem',
                label: label('使用流畅阅读翻译', 'Translate with FluentRead'),
                onShowing: (_event: any, context: any) => {
                    const win = context?.menuElem?.ownerGlobal || context?.window || zotero.getMainWindow?.();
                    const enabled = hasTranslatablePDF(win);
                    context?.setVisible?.(true);
                    context?.setEnabled?.(enabled);
                },
                onCommand: (_event: any, context: any) => {
                    const win = context?.menuElem?.ownerGlobal || context?.window || zotero.getMainWindow?.();
                    triggerTranslateSelected(win);
                },
            }],
        });
        const toolsRegistered = register({
            menuID: 'fluentread-zotero-tools-workspace',
            pluginID,
            target: 'main/menubar/tools',
            menus: [{
                menuType: 'menuitem',
                label: label('流畅阅读工作台', 'FluentRead workspace'),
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
    const unloadWindow = ({window: win}: {window: any}) => {
        clearNotifications(win);
        const cleanup = mounted.get(win);
        mounted.delete(win);
        cleanup?.();
        for (const button of readerButtons) {
            const owner = button.ownerDocument?.defaultView;
            if (!button.isConnected || owner?.closed || owner?.top === win) {button.remove(); readerButtons.delete(button);}
        }
    };
    const loadWindow = ({window: win}: {window: any}) => {
        if (disposed || !ready || usingMenuManager || !win || mounted.has(win)) return;
        const doc = win.document;
        if (!doc) return;
        const cleanups: Array<() => void> = [];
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
        addMenu('menu_ToolsPopup', 'fluentread-zotero-workspace', label('流畅阅读工作台', 'FluentRead workspace'), false);
        mounted.set(win, () => cleanups.splice(0).forEach(cleanup => cleanup()));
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
            try {
                if (zotero.initializationPromise) await zotero.initializationPromise;
                if (disposed || generation !== startupGeneration) return;
                if (zotero.uiReadyPromise) await zotero.uiReadyPromise;
                if (disposed || generation !== startupGeneration) return;
                const profileDirectory = environment.Services.dirsvc.get('ProfD', environment.Components.interfaces.nsIFile).path;
                // Sandbox 的 Web 构造器是非枚举属性，不能通过对象展开复制。
                host = createZoteroHost({
                    Zotero: zotero, IOUtils: environment.IOUtils, PathUtils: environment.PathUtils,
                    DOMParser: environment.DOMParser, profileDirectory, notify,
                });
                ready = true;
                if (typeof zotero.Reader?.registerEventListener === 'function') {
                    zotero.Reader.registerEventListener('renderTextSelectionPopup', selectionListener, pluginID);
                    zotero.Reader.registerEventListener('renderToolbar', toolbarListener, pluginID);
                    readerListenersRegistered = true;
                }
                usingMenuManager = typeof zotero.MenuManager?.registerMenu === 'function' && registerMenusWithManager();
                if (!usingMenuManager) {
                    for (const win of zotero.getMainWindows?.() || []) loadWindow({window: win});
                }
            } finally {
                if (generation === startupGeneration) starting = false;
            }
        },
        async shutdown(_data?: BootstrapData, reason?: number) {
            if (disposed && !starting) return;
            disposed = true;
            ready = false;
            startupGeneration++;
            if (readerListenersRegistered) {
                readerListenersRegistered = false;
                try {zotero.Reader?.unregisterEventListener?.('renderTextSelectionPopup', selectionListener);} catch (error) {logError('Reader.unregisterEventListener.selection', error);}
                try {zotero.Reader?.unregisterEventListener?.('renderToolbar', toolbarListener);} catch (error) {logError('Reader.unregisterEventListener.toolbar', error);}
            }
            if (usingMenuManager) {
                unregisterMenusFromManager();
                usingMenuManager = false;
            }
            if (reason === APP_SHUTDOWN) {
                mounted.clear();
                readerButtons.clear();
            } else {
                for (const win of [...mounted.keys()]) unloadWindow({window: win});
                for (const button of readerButtons) button.remove();
                readerButtons.clear();
            }
            clearNotifications();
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
