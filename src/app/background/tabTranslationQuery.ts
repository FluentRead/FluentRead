/**
 * @file src/app/background/tabTranslationQuery.ts
 * 文件职责：把「向 content script 回源查询某标签页全文翻译真值」与顶层导航识别下沉为后台共享模块，供右键菜单、工具栏一键翻译与角标复用同一份真值与生命周期边界。
 * 主要内容：createTabTranslationStateReader 绑定 TabTranslationStateStore 返回读取器，支持按事件键合并同一后台事件触发的在途回源查询，并在 loading 探活或 documentToken 变更时识别真实顶层重载；registerTabNavigationObserver 统一分发 tabs.onUpdated/onRemoved，仅在顶层文档 URL 变更或探活确认重载时重置共享状态与文档身份，子 frame 加载与同文档锚点更新保留译文状态与在途操作队列。
 * 模块边界：这里只封装状态查询、共享顶层导航判定与缓存写回，不渲染菜单文案、不设置图标角标、不发起正文翻译；展示决策与业务队列归各自 runtime 模块。
 */
import {normalizeTranslationToolbarStatus} from '@/src/features/full-page-translation/toolbarStatus';
import {type TabTranslationState, TabTranslationStateStore} from './tabTranslationState';

export interface FullPageStateResponse {
    status?: string;
    documentToken?: string;
    isTranslated?: boolean;
    isSiteDisabled?: boolean;
    toolbarStatus?: unknown;
}

export interface TabTranslationReadOptions {
    readonly force?: boolean;
    /** 合并同一后台事件（如 loading/complete/activated）在菜单与角标间触发的重复回源查询。 */
    readonly joinKey?: string;
    /** 为 true 时来自无 URL 变化的 loading 探活：顶层失联或返回新 documentToken 时触发真实重载重置。 */
    readonly probeLoading?: boolean;
}

/** 读取标签页翻译真值：force 为 true 时跳过缓存强制回源，用于菜单点击等需要最新态的场景。 */
export type TabTranslationStateReader = (
    tabId: number,
    force?: boolean | TabTranslationReadOptions,
) => Promise<TabTranslationState>;

export type TabNavigationUpdateEvent =
    | {readonly kind: 'navigation' | 'loading' | 'complete'; readonly tabId: number; readonly readOptions: TabTranslationReadOptions}
    | {readonly kind: 'url'; readonly tabId: number; readonly readOptions?: undefined};

export interface TabNavigationObserver {
    onReset?(tabId: number, fromProbe: boolean): void;
    onUpdate?(event: TabNavigationUpdateEvent): void;
    onRemoved?(tabId: number): void;
}

interface PendingTabQuery {
    readonly promise: Promise<TabTranslationState>;
    readonly isCurrent: () => boolean;
    readonly joinKey?: string;
}

interface TabNavigationHub {
    readonly queries: Map<number, PendingTabQuery>;
    readonly documentUrls: Map<number, string>;
    readonly documentTokens: Map<number, string>;
    readonly observers: Set<TabNavigationObserver>;
    tabsApi?: object;
}

// 菜单、工具栏与角标共享同一个状态仓库、在途查询与顶层导航判定；最新查询完成即释放条目。
const navigationHubs = new WeakMap<TabTranslationStateStore, TabNavigationHub>();

function getHub(store: TabTranslationStateStore): TabNavigationHub {
    let hub = navigationHubs.get(store);
    if (!hub) {
        hub = {
            queries: new Map(),
            documentUrls: new Map(),
            documentTokens: new Map(),
            observers: new Set(),
        };
        navigationHubs.set(store, hub);
    }
    return hub;
}

function documentUrlKey(url: unknown): string | undefined {
    if (typeof url !== 'string' || !url) return undefined;
    const hashIndex = url.indexOf('#');
    return hashIndex >= 0 ? url.slice(0, hashIndex) : url;
}

function resetTabTopLevelDocument(
    store: TabTranslationStateStore,
    hub: TabNavigationHub,
    tabId: number,
    fromProbe: boolean,
    nextState?: TabTranslationState,
): TabTranslationState {
    hub.documentTokens.delete(tabId);
    store.reset(tabId);
    const snapshot = nextState ? store.set(tabId, nextState) : store.get(tabId);
    for (const observer of hub.observers) observer.onReset?.(tabId, fromProbe);
    return snapshot;
}

/**
 * 将右键菜单、工具栏一键翻译与角标挂接到共享的 tabs.onUpdated/onRemoved 分发器。
 * 仅在顶层文档 URL（不含锚点）实际变化或 loading 探活确认重载时重置共享状态，
 * 子 frame 加载和同文档 History/锚点更新不再误清空译文状态或作废在途点击。
 */
export function registerTabNavigationObserver(
    store: TabTranslationStateStore,
    observer: TabNavigationObserver,
): void {
    const hub = getHub(store);
    hub.observers.add(observer);
    const tabs = browser.tabs;
    if (hub.tabsApi === tabs) return;
    hub.tabsApi = tabs;
    tabs.onUpdated.addListener((tabId: number, changeInfo: {status?: string; url?: string}, tab?: {url?: string}) => {
        const changeUrlKey = documentUrlKey(changeInfo.url);
        const tabUrlKey = documentUrlKey(tab?.url);
        const previousUrlKey = hub.documentUrls.get(tabId);
        const nextUrlKey = changeUrlKey ?? tabUrlKey;
        if (changeInfo.status === 'loading') {
            const urlChanged = changeUrlKey !== undefined
                ? (previousUrlKey === undefined || previousUrlKey !== changeUrlKey)
                : (tabUrlKey !== undefined && previousUrlKey !== undefined && previousUrlKey !== tabUrlKey);
            if (nextUrlKey !== undefined) hub.documentUrls.set(tabId, nextUrlKey);
            if (urlChanged) {
                resetTabTopLevelDocument(store, hub, tabId, false);
                const readOptions: TabTranslationReadOptions = {force: true, joinKey: 'loading'};
                for (const item of hub.observers) item.onUpdate?.({kind: 'navigation', tabId, readOptions});
                return;
            }
            const readOptions: TabTranslationReadOptions = {force: true, joinKey: 'loading', probeLoading: true};
            for (const item of hub.observers) item.onUpdate?.({kind: 'loading', tabId, readOptions});
            return;
        }
        if (nextUrlKey !== undefined) hub.documentUrls.set(tabId, nextUrlKey);
        if (changeInfo.status === 'complete') {
            const readOptions: TabTranslationReadOptions = {force: true, joinKey: 'complete'};
            for (const item of hub.observers) item.onUpdate?.({kind: 'complete', tabId, readOptions});
            return;
        }
        if (typeof changeInfo.url === 'string') {
            for (const item of hub.observers) item.onUpdate?.({kind: 'url', tabId});
        }
    });
    tabs.onRemoved.addListener((tabId: number) => {
        hub.documentUrls.delete(tabId);
        hub.documentTokens.delete(tabId);
        store.delete(tabId);
        for (const item of hub.observers) item.onRemoved?.(tabId);
    });
}

/**
 * 绑定状态仓库返回真值读取器。
 *
 * 命中完整缓存直接返回；否则向 content script 查询并写回缓存。支持按 joinKey 合并同事件重复查询；
 * 浏览器内部页或尚未注入内容脚本的页面查询失败时，普通查询沿用当前安全状态，loading 探活则触发顶层重置。
 */
export function createTabTranslationStateReader(
    tabTranslationStates: TabTranslationStateStore,
): TabTranslationStateReader {
    const hub = getHub(tabTranslationStates);
    const queries = hub.queries;
    return (tabId: number, optionsOrForce: boolean | TabTranslationReadOptions = false): Promise<TabTranslationState> => {
        const force = typeof optionsOrForce === 'boolean' ? optionsOrForce : optionsOrForce.force === true;
        const joinKey = typeof optionsOrForce === 'object' ? optionsOrForce.joinKey : undefined;
        const probeLoading = typeof optionsOrForce === 'object' && optionsOrForce.probeLoading === true;
        if (!force && tabTranslationStates.hasCompleteState(tabId)) return Promise.resolve(tabTranslationStates.get(tabId));
        if (joinKey !== undefined) {
            const existing = queries.get(tabId);
            if (existing && existing.joinKey === joinKey && existing.isCurrent()) return existing.promise;
        }
        const current = tabTranslationStates.beginQuery(tabId);
        // 先登记 Promise 再调用浏览器端口，同步异常也能读取已登记的最新查询身份。
        let pending!: PendingTabQuery;
        const query: Promise<TabTranslationState> = Promise.resolve().then(async () => {
            try {
                const response = await browser.tabs.sendMessage(tabId, {
                    type: 'getFullPageTranslationState',
                }, {frameId: 0}) as FullPageStateResponse | undefined;
                if (current() && response?.status === 'success') {
                    const nextState: TabTranslationState = {
                        toolbarStatus: normalizeTranslationToolbarStatus(response.toolbarStatus),
                        isTranslated: response.isTranslated === true,
                        isSiteDisabled: response.isSiteDisabled === true,
                    };
                    const nextToken = typeof response.documentToken === 'string' && response.documentToken
                        ? response.documentToken : undefined;
                    const previousToken = hub.documentTokens.get(tabId);
                    if (nextToken !== undefined) {
                        const tokenChanged = previousToken !== undefined && previousToken !== nextToken;
                        const snapshot = tokenChanged
                            ? resetTabTopLevelDocument(tabTranslationStates, hub, tabId, true, nextState)
                            : tabTranslationStates.set(tabId, nextState);
                        hub.documentTokens.set(tabId, nextToken);
                        return snapshot;
                    }
                    return tabTranslationStates.set(tabId, nextState);
                }
            } catch {
                // 内部页或尚未注入内容脚本的页面查询失败，沿用当前安全状态；loading 探活失败则确认顶层已卸载。
            }
            if (current()) {
                if (probeLoading) {
                    return resetTabTopLevelDocument(tabTranslationStates, hub, tabId, true);
                }
                return tabTranslationStates.set(tabId, tabTranslationStates.get(tabId));
            }
            const latest = queries.get(tabId);
            return latest && latest !== pending ? latest.promise : tabTranslationStates.get(tabId);
        }).finally(() => {if (queries.get(tabId) === pending) queries.delete(tabId);});
        pending = {promise: query, isCurrent: current, joinKey};
        queries.set(tabId, pending);
        return query;
    };
}
