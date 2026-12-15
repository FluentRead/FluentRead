/**
 * @file src/app/background/contextMenuRuntime.ts
 * 文件职责：管理后台右键菜单的安装、状态同步和点击路由，让菜单结构随设置重建，让标题随当前标签页的翻译与网站状态更新。
 * 主要内容：等待配置就绪后创建菜单并记录已落地属性，按顺序执行原生写入与重建；Safari 省略不支持的 visible 创建字段并隔离单项创建失败以保留其余菜单。轻量动作直接发往目标 frame，全文和网站开关按文档排队，旧文档回复及失败提示均受归属检查。一键翻译模式在工具栏右键菜单提供快捷面板。
 * 模块边界：这里只编排 browser.contextMenus、tabs 与 app 层状态，不推导菜单结构、不渲染文案、不执行翻译；结构归 core/context-menu，文案归 core/context-menu/presentation，动作归 contextMenuActions。
 */
import {buildContextMenuPlan, resolveContextMenuPresentation, type ContextMenuPlanItem} from '@/src/core/context-menu/domain';
import {configReady, subscribeConfig} from '@/src/services/config/store';
import {handleNativePdfSelectionMenuClick, type ContextMenuClickInfo, type ContextMenuClickTab} from './contextMenuActions';
import {readContextMenuSettings, type ContextMenuSettingsSnapshot} from './contextMenuPreferences';
import {renderContextMenuTitle} from '@/src/core/context-menu/presentation';
import {isBrowserTabId, type TabTranslationState, TabTranslationStateStore} from './tabTranslationState';
import {createTabTranslationStateReader, registerTabNavigationObserver, type TabTranslationReadOptions} from './tabTranslationQuery';
import {ensureUiLanguageBundle} from '@/src/platform/i18n/uiLanguageBundles';
import {browserCapabilities} from '@/src/platform/browser/capabilities';
import {createContextMenuStateCapture, createContextMenuUpdater, type ContextMenuNativePresentation} from './contextMenuUpdates';
import {createContextMenuClickHandler} from './contextMenuClicks';
import {createToolbarQuickPanelMenu, handleToolbarQuickPanelClick} from './toolbarActionRuntime';

const NEUTRAL_STATE: TabTranslationState = {isTranslated: false, isSiteDisabled: false};

export interface BackgroundContextMenuRuntime {
    readonly isSupported: boolean;
    update(tabId: number): Promise<void>;
}

/**
 * 组装右键菜单与标签页生命周期。
 *
 * 该模块只保存 worker 瞬时状态；页面是否已翻译仍以 content script 的回复为真值。
 */
export function installBackgroundContextMenus(
    tabTranslationStates: TabTranslationStateStore,
): BackgroundContextMenuRuntime {
    // Thunderbird 使用邮件工具栏；Firefox Android 可能只暴露不完整的菜单接口。
    const menus = browser.contextMenus;
    const isSupported = browserCapabilities.browser !== 'thunderbird'
        && typeof menus?.create === 'function'
        && typeof menus.removeAll === 'function'
        && typeof menus.update === 'function'
        && typeof menus.onClicked?.addListener === 'function';
    let settings: ContextMenuSettingsSnapshot = readContextMenuSettings();
    let plan: readonly ContextMenuPlanItem[] = [];
    let syncQueue: Promise<void> = Promise.resolve(), initialized: Promise<void> = Promise.resolve();
    let mutationQueue: Promise<void> = Promise.resolve();
    const appliedPresentations = new Map<string, ContextMenuNativePresentation>();
    const readOptionsByTab = new Map<number, TabTranslationReadOptions>();
    const readTabTranslationState = createTabTranslationStateReader(tabTranslationStates);

    // 已发出的原生写入无法取消；让后续更新和结构重建排在它之后，保证最新结果最后落地。
    const mutate = (work: () => Promise<void>): Promise<void> => {
        mutationQueue = mutationQueue.catch(() => undefined).then(work);
        return mutationQueue;
    };
    const isSafari = browserCapabilities.browser === 'safari';
    const update = createContextMenuUpdater({
        isSupported, supportsVisible: !isSafari, getSettings: () => settings, getPlan: () => plan, mutate, appliedPresentations,
        readTabTranslationState: (tabId, force) => readTabTranslationState(tabId, readOptionsByTab.get(tabId) ?? force),
        captureState: createContextMenuStateCapture(tabTranslationStates),
    });
    const updateWithOptions = (tabId: number, options?: TabTranslationReadOptions): Promise<void> => {
        if (options) readOptionsByTab.set(tabId, options); else readOptionsByTab.delete(tabId);
        return update(tabId).finally(() => { if (options && readOptionsByTab.get(tabId) === options) readOptionsByTab.delete(tabId); });
    };
    const refreshActiveTab = (requested?: ContextMenuSettingsSnapshot): void => {
        void browser.tabs.query({active: true, lastFocusedWindow: true}).then(async (tabs: ContextMenuClickTab[]) => {
            if (requested && requested !== settings) return;
            const active = tabs.find(tab => isBrowserTabId(tab.id));
            if (active?.id !== undefined) await updateWithOptions(active.id);
        }).catch((error: unknown) => console.error('Error querying context menu active tab:', error));
    };
    const createItems = async (snapshot: ContextMenuSettingsSnapshot): Promise<ContextMenuPlanItem[]> => {
        if (snapshot.toolbarQuickPanel) await createToolbarQuickPanelMenu(snapshot.titleContext.language);
        const items = snapshot.enabled ? [...buildContextMenuPlan(snapshot.toggles)] : [], created: ContextMenuPlanItem[] = [];
        const initial = resolveContextMenuPresentation(items, NEUTRAL_STATE, snapshot.display);
        for (const [index, item] of items.entries()) {
            if (snapshot !== settings) break;
            const properties = {title: renderContextMenuTitle(initial[index], snapshot.titleContext), visible: initial[index].visible};
            const descriptor = {id: item.menuItemId, ...(item.parentId ? {parentId: item.parentId} : {}), title: properties.title, ...(isSafari ? {} : {visible: properties.visible}), contexts: [...item.contexts]};
            if (isSafari) {
                try { await menus.create(descriptor); } catch (error) { console.warn('[FluentRead] Safari 右键菜单项创建失败，已跳过:', item.menuItemId, error); continue; }
            } else await menus.create(descriptor);
            appliedPresentations.set(item.menuItemId, properties);
            created.push(item);
        }
        return created;
    };

    const sync = (): Promise<void> => {
        const requested = settings;
        syncQueue = syncQueue.then(async () => {
            if (requested !== settings) return;
            await ensureUiLanguageBundle(requested.titleContext.language);
            if (requested !== settings) return;
            await mutate(async () => {
                if (requested !== settings) return;
                plan = []; appliedPresentations.clear();
                await menus.removeAll();
                const items = await createItems(requested);
                if (requested !== settings) { appliedPresentations.clear(); await menus.removeAll(); return; }
                plan = items;
            });
            if (requested !== settings) return;
            refreshActiveTab(requested);
        }).catch((error) => { console.error('Error syncing context menu:', error); });
        return syncQueue;
    };

    const clicks = createContextMenuClickHandler({ready: async () => {await initialized; await syncQueue;},
        getSettings: () => settings, getPlan: () => plan, tabTranslationStates, readTabTranslationState, update});

    if (!isSupported) {
        console.log('不支持右键菜单');
    } else {
        initialized = configReady.then(() => {
            settings = readContextMenuSettings();
            const initialSync = sync();
            subscribeConfig(() => {
                const next = readContextMenuSettings();
                if (next.signature !== settings.signature) { settings = next; void sync(); return; }
                if (next.disabledDomainsSignature !== settings.disabledDomainsSignature) { settings = next; refreshActiveTab(next); }
            });
            return initialSync;
        }).catch(error => console.error('Error initializing context menu:', error));

        browser.contextMenus.onClicked.addListener((info: any, tab: any) => {
            if (handleToolbarQuickPanelClick(info.menuItemId, tab)) return;
            if (handleNativePdfSelectionMenuClick(info as ContextMenuClickInfo, (tab ?? {}) as ContextMenuClickTab)) return;
            void clicks.handleClick(info as ContextMenuClickInfo, (tab ?? {}) as ContextMenuClickTab);
        });
    }

    browser.tabs.onActivated.addListener((activeInfo: any) => { if (isSupported) void updateWithOptions(activeInfo.tabId, {force: true, joinKey: 'activated'}); });
    registerTabNavigationObserver(tabTranslationStates, {
        onReset: (tabId, fromProbe) => { clicks.reset(tabId); if (fromProbe) void update(tabId, tabTranslationStates.get(tabId)); },
        onUpdate: ({tabId, readOptions}) => { if (isSupported) void updateWithOptions(tabId, readOptions); },
        onRemoved: (tabId) => { clicks.reset(tabId); readOptionsByTab.delete(tabId); },
    });
    browser.windows?.onFocusChanged?.addListener((windowId: number) => { if (isSupported && windowId >= 0) refreshActiveTab(); });

    return {isSupported, update: (tabId: number) => updateWithOptions(tabId)};
}
