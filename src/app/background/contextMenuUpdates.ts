/**
 * @file src/app/background/contextMenuUpdates.ts
 * 文件职责：按活动标签页的页面类型与真实翻译状态更新全局右键菜单，并保证迟到查询不会覆盖当前菜单。
 * 主要内容：提供文档和快照归属捕获工厂，识别普通网页、PDF、扩展阅读页与不可翻译页，按接受顺序屏蔽旧请求，复用点击结果快照或只读取一次页面真值，仅为标题或可见性发生变化的条目写入原生菜单。
 * 模块边界：只处理菜单标题与可见性的异步更新，不创建或删除菜单、不订阅配置、不执行点击；原生串行队列及结构生命周期由安装模块持有。
 */
import {resolveContextMenuPresentation, type ContextMenuPageState, type ContextMenuPlanItem} from '@/src/core/context-menu/domain';
import {renderContextMenuTitle} from '@/src/core/context-menu/presentation';
import {config} from '@/src/services/config/store';
import {classifyContextMenuPageKind, resolveContextMenuSiteDisabled} from './contextMenuPageContext';
import {isBrowserTabId, type TabTranslationState, type TabTranslationStateStore} from './tabTranslationState';
import type {TabTranslationStateReader} from './tabTranslationQuery';
import type {ContextMenuClickTab} from './contextMenuActions';
import type {ContextMenuSettingsSnapshot} from './contextMenuPreferences';

/** 只记录浏览器已经成功创建或更新的属性；失败的写入不得成为下次跳过更新的依据。 */
export interface ContextMenuNativePresentation {
    readonly title: string;
    readonly visible: boolean;
}

interface ContextMenuUpdateDependencies {
    readonly isSupported: boolean;
    readonly supportsVisible?: boolean;
    readonly getSettings: () => ContextMenuSettingsSnapshot;
    readonly getPlan: () => readonly ContextMenuPlanItem[];
    readonly mutate: (work: () => Promise<void>) => Promise<void>;
    readonly readTabTranslationState: TabTranslationStateReader;
    readonly captureState: (tabId: number, known?: TabTranslationState) => () => boolean;
    readonly appliedPresentations: Map<string, ContextMenuNativePresentation>;
}

/** 文档身份和已知真值属于同一次更新；等待活动页查询或原生写入时持续复验。 */
export function createContextMenuStateCapture(
    tabTranslationStates: Pick<TabTranslationStateStore, 'captureDocument' | 'get'>,
): ContextMenuUpdateDependencies['captureState'] {
    return (tabId, known) => {
        const currentDocument = tabTranslationStates.captureDocument(tabId);
        return () => {
            if (!currentDocument()) return false;
            if (!known) return true;
            // 快照等待活动页查询或原生队列时可能被更新；旧状态不能借用新文档或覆盖新真值。
            const latest = tabTranslationStates.get(tabId);
            return known.isTranslated === latest.isTranslated && known.isSiteDisabled === latest.isSiteDisabled
                && known.toolbarStatus === latest.toolbarStatus;
        };
    };
}

/** 配置与结构读取器提供当前身份；mutate 与重建共享同一原生写入队列。 */
export function createContextMenuUpdater({isSupported, supportsVisible = true, getSettings, getPlan, mutate, readTabTranslationState, captureState, appliedPresentations}: ContextMenuUpdateDependencies) {
    let updateRequest = 0;
    let acceptedUpdate = 0;
    const unchanged = (menuItemId: string, properties: ContextMenuNativePresentation): boolean => {
        const previous = appliedPresentations.get(menuItemId);
        return previous?.title === properties.title && (!supportsVisible || previous.visible === properties.visible);
    };
    return async (tabId: number, known?: TabTranslationState): Promise<void> => {
        if (!isSupported || getPlan().length === 0 || !isBrowserTabId(tabId)) return;
        const snapshot = getSettings(), items = getPlan(), request = ++updateRequest;
        const ownsState = captureState(tabId, known);
        const ownsMenu = () => ownsState() && snapshot === getSettings() && items === getPlan();
        const current = () => ownsMenu() && request === acceptedUpdate;
        try {
            // 只接受当前活动页；忽略后台页请求时，不取消已接受的活动页更新。
            const activeTabs = await browser.tabs.query({active: true, lastFocusedWindow: true}) as ContextMenuClickTab[];
            const activeTab = activeTabs.find(tab => tab.id === tabId);
            if (!ownsMenu() || request < acceptedUpdate || !activeTab) return;
            acceptedUpdate = request;
            const tabUrl = activeTab.url || activeTab.pendingUrl;
            const pageKind = classifyContextMenuPageKind(tabUrl);
            let pageState: ContextMenuPageState;
            if (pageKind === 'unsupported' || pageKind === 'documentReader') {
                pageState = {isTranslated: false, isSiteDisabled: false, isTranslating: false, pageKind};
            } else if (pageKind === 'pdf') {
                pageState = {
                    isTranslated: false,
                    isSiteDisabled: resolveContextMenuSiteDisabled(tabUrl, false, config.disabledExtensionDomains),
                    isTranslating: false,
                    pageKind,
                };
            } else {
                const state = known ?? await readTabTranslationState(tabId, true);
                if (!current()) return;
                pageState = {
                    isTranslated: state.isTranslated,
                    isSiteDisabled: resolveContextMenuSiteDisabled(tabUrl, state.isSiteDisabled, config.disabledExtensionDomains),
                    isTranslating: state.isTranslated && state.toolbarStatus === 'translating',
                    pageKind,
                };
            }
            const presentations = resolveContextMenuPresentation(items, pageState, snapshot.display).map(item => ({
                menuItemId: item.menuItemId,
                properties: {title: renderContextMenuTitle(item, snapshot.titleContext), visible: item.visible},
            }));
            if (presentations.every(item => unchanged(item.menuItemId, item.properties))) return;
            await mutate(async () => {
                if (!current()) return;
                // 真值查询与原生写入可能排队很久，落地前重新确认当前活动页。
                const active = await browser.tabs.query({active: true, lastFocusedWindow: true}) as ContextMenuClickTab[];
                if (!current() || !active.some(tab => tab.id === tabId)) return;
                for (const item of presentations) {
                    if (!current()) return;
                    if (unchanged(item.menuItemId, item.properties)) continue;
                    try {
                        // 发出的写入尚未落地时结果未知；后来的反向更新不能借用旧缓存而被错误跳过。
                        appliedPresentations.delete(item.menuItemId);
                        const nativeProperties = supportsVisible ? item.properties : {title: item.properties.title};
                        await browser.contextMenus.update(item.menuItemId, nativeProperties);
                        appliedPresentations.set(item.menuItemId, item.properties);
                    } catch (error) {
                        console.error('Failed to update context menu:', error);
                    }
                }
            });
        } catch (error) {
            console.error('Failed to update context menu:', error);
        }
    };
}
