/**
 * @file src/app/content/pageAvailability.ts
 * 文件职责：统一协调 content 总开关、站点禁用、YouTube SPA 路由与页面功能的 activate/dispose 边界。
 * 主要内容：幂等启停 MAIN-world bridge 和页面 feature，合并同步与在途协调请求，限制失效挂载重试次数，维护视频字幕路由挂载；按排除普通锚点的页面身份记录自动翻译意图，使新 SPA 页面可重新启动、手动恢复后的同页保持原文，并让自动翻译不受非必要 UI 的异步挂载阻塞。
 * 模块边界：本模块通过 composition root 注入当前路由、可用性、挂载器和全文状态，不读取全局配置、不操作具体功能 DOM；具体 feature 保留自己的清理实现。
 * 路由基线：路由处理器提供 resync，运行时重新启用时以当前地址为基线。
 */
import {getPageTranslationMaterialIdentity} from '@/src/services/translation/context/policy';

/** 自动翻译与篇章上下文共用页面材料身份，避免普通阅读锚点使其失效边界不同。 */
export const getAutoTranslationPageIdentity = getPageTranslationMaterialIdentity;

export interface ContentPageAvailabilityDependencies {
    isEnabled(): boolean;
    isPageFeaturesActive(): boolean;
    isVideoPage(): boolean;
    getPageIdentity?(): string;
    shouldAutomaticallyTranslate(): boolean;
    isFullPageTranslationActive(): boolean;
    setMainWorldBridgesEnabled(enabled: boolean): void;
    activatePageFeatures(): Promise<void>;
    disposePageFeatures(): void;
    mountVideoSubtitle(): () => void;
    autoTranslate(): void;
}

export interface ContentPageAvailabilityRuntime {
    needsLifecycleReconcile(): boolean;
    reconcile(): Promise<void>;
    refreshAutoTranslation(): void;
    syncVideoSubtitlePage(): void;
    disposeVideoSubtitlePage(): void;
}

/** 以最新页面配置重试功能挂载；跨 await 后复核当前 owner，不复活失效页面。 */
export async function reconcileCurrentContentPage(
    reconcile: () => Promise<void>,
    getRegistry: () => {reconcileEnabled(): Promise<readonly {status: string}[]>} | null,
    isAvailable: () => boolean,
    isEnabled: () => boolean,
): Promise<boolean> {
    await reconcile();
    if (!isAvailable()) return false;
    if (!isEnabled()) return true;
    const owner = getRegistry();
    if (!owner) return false;
    const results = await owner.reconcileEnabled();
    return isAvailable() && isEnabled() && getRegistry() === owner && results.every(result => result.status !== 'failed');
}

/** 创建一个 document 私有的可用性协调器，避免配置订阅和路由事件各自维护半套状态。 */
export function createContentPageAvailabilityRuntime(
    dependencies: ContentPageAvailabilityDependencies,
): ContentPageAvailabilityRuntime {
    let videoSubtitlePageActive = false;
    let disposeVideoSubtitle: (() => void) | null = null;
    let shouldAutomaticallyTranslate = false;
    let autoTranslationPageIdentity: string | null = null;
    let pendingReconcile: Promise<void> | null = null;
    let reconcileRequestVersion = 0;
    let disabledStateApplied = false;
    let mainWorldBridgesEnabled = false;
    const syncMainWorldBridges = (enabled: boolean): void => {
        if (mainWorldBridgesEnabled === enabled) return;
        mainWorldBridgesEnabled = enabled;
        dependencies.setMainWorldBridgesEnabled(enabled);
    };

    const disposeVideoSubtitlePage = (): void => {
        disposeVideoSubtitle?.();
        disposeVideoSubtitle = null;
        videoSubtitlePageActive = false;
    };
    const syncVideoSubtitlePage = (): void => {
        const shouldMount = dependencies.isEnabled() && dependencies.isVideoPage();
        if (shouldMount === videoSubtitlePageActive) return;
        disposeVideoSubtitlePage();
        if (!shouldMount) return;
        disposeVideoSubtitle = dependencies.mountVideoSubtitle();
        videoSubtitlePageActive = true;
    };
    const refreshAutoTranslation = (): void => {
        if (!dependencies.isEnabled()) {
            shouldAutomaticallyTranslate = false;
            autoTranslationPageIdentity = null;
            return;
        }
        const pageIdentity = getAutoTranslationPageIdentity(dependencies.getPageIdentity?.() ?? '');
        const nextValue = dependencies.shouldAutomaticallyTranslate();
        const shouldStartNow = nextValue && (!shouldAutomaticallyTranslate || autoTranslationPageIdentity !== pageIdentity);
        shouldAutomaticallyTranslate = nextValue;
        // 同页面已尝试过即保留用户之后的恢复意图；新页面与规则重新开启才重新授权。
        autoTranslationPageIdentity = pageIdentity;
        if (shouldStartNow && !dependencies.isFullPageTranslationActive()) dependencies.autoTranslate();
    };
    const disablePageRuntime = (): void => {
        shouldAutomaticallyTranslate = false;
        autoTranslationPageIdentity = null;
        if (disabledStateApplied) return;
        disabledStateApplied = true;
        mainWorldBridgesEnabled = false;
        dependencies.setMainWorldBridgesEnabled(false);
        disposeVideoSubtitlePage();
        dependencies.disposePageFeatures();
    };
    const reconcileLatest = async (): Promise<void> => {
        const requestVersion = reconcileRequestVersion;
        // activate 可能跨越配置写入或站点规则变化；每次 await 后都重新读取权威状态。
        for (let attempt = 0; attempt < 2; attempt += 1) {
            if (!dependencies.isEnabled()) {
                disablePageRuntime();
                return;
            }
            disabledStateApplied = false;
            syncMainWorldBridges(true);
            const activation = dependencies.activatePageFeatures();
            // 视频字幕运行时独立动态加载；与页面功能激活并行启动以缩短冷启动 TTFS。
            // 若激活期间禁用或持续失效，disablePageRuntime 会同步取消已挂载的视频运行时。
            if (dependencies.isEnabled()) syncVideoSubtitlePage();
            // composition root 同步发布 featureController 并挂载按需样式，不阻塞在语言包读取上。
            // 全文会话自持 DOM observer 和取消域，不必等待 share-card 等 UI 完成。
            if (dependencies.isEnabled() && dependencies.isPageFeaturesActive()) refreshAutoTranslation();
            await activation;
            if (!dependencies.isEnabled()) {
                disablePageRuntime();
                return;
            }
            // 失效期间 dispose 会让刚完成的 activation 过期；若已有更新请求则交由外层循环统一重跑，避免重复激活。
            if (!dependencies.isPageFeaturesActive()) {
                if (reconcileRequestVersion !== requestVersion) return;
                continue;
            }
            syncMainWorldBridges(true);
            syncVideoSubtitlePage();
            refreshAutoTranslation();
            return;
        }
        // 持续失效的挂载不能占满微任务队列；释放半挂载状态，等待下一次真实状态变更。
        disablePageRuntime();
    };
    const reconcile = (): Promise<void> => {
        // 关闭必须同步回收，不能排在仍可能悬挂的 activation 后面。
        if (!dependencies.isEnabled()) {
            disablePageRuntime();
        }
        reconcileRequestVersion += 1;
        if (pendingReconcile) return pendingReconcile;
        const task = Promise.resolve().then(async () => {
            try {
                let observedVersion: number;
                do {
                    observedVersion = reconcileRequestVersion;
                    await reconcileLatest();
                } while (observedVersion !== reconcileRequestVersion);
            } finally {
                // 同步释放批次，避免完成后的微任务窗口吞掉下一次启停请求。
                pendingReconcile = null;
            }
        });
        pendingReconcile = task;
        // 本批调用方仍收到异常，后续独立请求可以恢复；忽略回声无需制造未处理拒绝。
        void task.catch(() => undefined);
        return task;
    };

    return {
        needsLifecycleReconcile: () => dependencies.isEnabled() !== dependencies.isPageFeaturesActive(),
        reconcile,
        refreshAutoTranslation,
        syncVideoSubtitlePage,
        disposeVideoSubtitlePage,
    };
}

/** 持有已提交路由的去重和执行顺序，避免正文适配清理会话后漏掉自动翻译。 */
export function createContentRouteChangeHandler(dependencies: {
    getHref(): string;
    routeChanged(href: string): void;
    resetTranslationRoute(): void;
    siteDisabled(href: string): boolean;
    currentSiteDisabled(): boolean;
    applySiteDisabledState(disabled: boolean): Promise<void>;
    pageAvailability: ContentPageAvailabilityRuntime;
    reconcileFeatures(): void;
}): (() => void) & {resync(): void} {
    let currentHref = dependencies.getHref();
    // 运行时关闭期间页面桥不会派发路由事件；重新启用时以当前地址为基线，避免回到旧地址被误判为未变化。
    const resync = () => { currentHref = dependencies.getHref(); };
    return Object.assign(() => {
        const href = dependencies.getHref();
        if (currentHref === href) return;
        const previousIdentity = getAutoTranslationPageIdentity(currentHref);
        currentHref = href;
        dependencies.routeChanged(href);
        // 普通目录锚点保留正在进行的请求和用户手动恢复；HashRouter 仍是新页面。
        if (getAutoTranslationPageIdentity(href) !== previousIdentity) dependencies.resetTranslationRoute();
        const disabled = dependencies.siteDisabled(href);
        if (disabled !== dependencies.currentSiteDisabled()) {
            void dependencies.applySiteDisabledState(disabled);
            return;
        }
        const availability = dependencies.pageAvailability;
        if (availability.needsLifecycleReconcile()) {
            void availability.reconcile();
            return;
        }
        availability.syncVideoSubtitlePage();
        dependencies.reconcileFeatures();
        availability.refreshAutoTranslation();
    }, {resync});
}
