/**
 * @file userscript/main.ts
 * 文件职责：油猴独立版（Unified Standalone）单入口引导器，编排路由桥、GM 网络适配、配置水合、三层交互（悬浮球 / 快捷面板 / 完整设置）、动态菜单与低开销空闲维护。
 * 主要内容：启动期不解压任何 Options CSS（由 shadow-root 按需懒解压）；连接 platform 消息总线、QuickPanel 锚定生命周期与 Full Options 浮层/独立页路由；仅在打开快捷面板或完整设置时同步计数，使用 requestIdleCallback + 30 分钟 GM 时间戳节流缓存维护。
 * 模块边界：只负责油猴顶层装配与离页资源回收，不实现翻译算法、设置表单或底层存储协议。
 */
import {setRuntimeFetch} from '@/src/platform/http/runtime';
import {installShadowAndRouteBridge} from '@/src/platform/shadow-ui/pageBridge';
import {showPageNotice} from '@/src/features/page-notice/public';
import {normalizeUiLanguage, translate} from '@/src/core/i18n';
import {
    findBestSiteRuleMatch,
    isExtensionDisabledOnSite,
    isFloatingBallDisabledOnSite,
    matchSiteRuleSpecificity,
    normalizeDisabledExtensionDomains,
    normalizeFloatingBallDisabledDomains,
    normalizeSiteHostname,
    resolveSiteAutoTranslateState,
} from '@/src/core/site-rules/domain';
import {waitForContentDocument} from '@/src/app/content/pageLifecycle';
import {getUserscriptFunction} from './api';
import browser, {resetPlatformMessageHandler, setPlatformMessageHandler} from './browser';
import {getUserscriptConfigCount} from './count';
import {createUserscriptContentContext} from './context';
import {userscriptFetch} from './http';
import {restoreUserscriptIcon} from './iconData';
import {ensureUserscriptConfig} from './initialize';
import {createUserscriptMenuController} from './menu';
import {setUserscriptPageStateBridge} from './pageState';
import {isUserscriptSettingsUrl} from './settingsPage';
import {
    completeUserscriptConfigPreparation,
    failUserscriptConfigPreparation,
} from './storage';
import {renderWithUiLanguageBundle} from './uiLanguageBundles';

declare global {
    // 脚本管理器可能在 SPA 状态变化时重新注入，因此在当前沙箱中保存幂等启动标记。
    var __fluentReadUserscriptBootstrapped: boolean | undefined;
}

const CACHE_MAINTENANCE_KEY = 'fluentread:lastCacheMaintenanceAt';
const CACHE_MAINTENANCE_INTERVAL_MS = 30 * 60 * 1000;

let disposeShadowAndRouteBridge: (() => void) | undefined;
let disposeUserscriptRuntime: (() => void) | undefined;
let pagehideListener: ((event: PageTransitionEvent) => void) | undefined;

async function waitForDocumentBody(): Promise<void> {
    if (document.readyState !== 'loading') return;
    await waitForContentDocument(document, new AbortController().signal);
}

function safePageNotice(message: string, tone: 'error' | 'success', key: string): void {
    try {
        showPageNotice(message, tone, {key});
    } catch {
        // 页面通知不可用时保留主流程与诊断。
    }
}

function currentHref(): string {
    return typeof globalThis.location?.href === 'string' ? globalThis.location.href : '';
}

function optionalExport<T>(mod: object, key: string): T | undefined {
    return Object.hasOwn(mod, key) ? (mod as Record<string, unknown>)[key] as T : undefined;
}

async function readLastCacheMaintenanceAt(): Promise<number> {
    const getValue = getUserscriptFunction('GM_getValue', 'getValue');
    if (typeof getValue !== 'function') return 0;
    try {
        const value = await Promise.resolve(getValue(CACHE_MAINTENANCE_KEY, 0));
        return typeof value === 'number' && Number.isFinite(value) ? value : 0;
    } catch {
        return 0;
    }
}

async function writeLastCacheMaintenanceAt(timestamp: number): Promise<void> {
    const setValue = getUserscriptFunction('GM_setValue', 'setValue');
    if (typeof setValue !== 'function') return;
    try {
        await Promise.resolve(setValue(CACHE_MAINTENANCE_KEY, timestamp));
    } catch {
        // 时间戳持久化失败不影响本次维护。
    }
}

function scheduleThrottledCacheMaintenance(
    isDisposed: () => boolean,
    runMaintenance: () => void,
): () => void {
    let cancelled = false;
    let idleHandle: number | null = null;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

    const cancel = () => {
        cancelled = true;
        if (idleHandle !== null && typeof globalThis.cancelIdleCallback === 'function') {
            globalThis.cancelIdleCallback(idleHandle);
            idleHandle = null;
        }
        if (timeoutHandle !== null) {
            clearTimeout(timeoutHandle);
            timeoutHandle = null;
        }
    };

    void readLastCacheMaintenanceAt().then((lastAt) => {
        if (cancelled || isDisposed()) return;
        const now = Date.now();
        if (lastAt > 0 && now - lastAt < CACHE_MAINTENANCE_INTERVAL_MS) return;

        const execute = () => {
            idleHandle = null;
            timeoutHandle = null;
            if (cancelled || isDisposed()) return;
            void writeLastCacheMaintenanceAt(Date.now());
            runMaintenance();
        };

        if (typeof globalThis.requestIdleCallback === 'function') {
            idleHandle = globalThis.requestIdleCallback(execute, {timeout: 5000});
        } else {
            timeoutHandle = setTimeout(execute, 2000);
        }
    }).catch(() => undefined);

    return cancel;
}

/**
 * 先安装页面路由桥和 GM 网络适配器，再归一化配置，最后动态加载共享内容应用。
 * 启动期不阻塞解压 Options CSS，仅在首次挂载对应 Shadow UI 时按需解压。
 */
async function bootstrap(): Promise<void> {
    if (globalThis.__fluentReadUserscriptBootstrapped) return;
    globalThis.__fluentReadUserscriptBootstrapped = true;
    if (globalThis.__FLUENTREAD_ICON_DATA__) {
        globalThis.__FLUENTREAD_ICON_DATA__ = restoreUserscriptIcon(globalThis.__FLUENTREAD_ICON_DATA__);
    }

    // 独立设置标签页只挂载设置 UI；不把主世界桥或内容翻译装进底层网页。
    const settingsPage = isUserscriptSettingsUrl(currentHref());
    if (!settingsPage) disposeShadowAndRouteBridge = installShadowAndRouteBridge();
    setRuntimeFetch(userscriptFetch);
    try {
        await ensureUserscriptConfig();
        completeUserscriptConfigPreparation();
    } catch (error) {
        failUserscriptConfigPreparation(error);
        throw error;
    }

    // 配置边界就绪后再加载运行模块，避免模块级初始化观察到尚未迁移的旧配置。
    const [platformModule, settingsModule, quickPanelModule, contentModule, translationModule, configModule] = await Promise.all([
        import('./platform'),
        import('./settings'),
        import('./quickPanel'),
        import('@/entrypoints/content'),
        import('@/src/app/content/features'),
        import('@/src/services/config/store'),
    ]);
    await configModule.configReady;
    const ctx = createUserscriptContentContext();
    const uiLanguage = () => normalizeUiLanguage(configModule.config.uiLanguage);
    const isFloatingBallHidden = optionalExport<() => boolean>(translationModule, 'isFloatingBallHiddenForPage');
    const restoreFloatingBallNow = optionalExport<() => void>(translationModule, 'restoreFloatingBallForPage');
    const getFloatingBallAnchor = optionalExport<() => HTMLElement | null>(translationModule, 'getFloatingBallAnchorElement');
    const setFloatingBallPopupOpen = optionalExport<(open: boolean) => void>(translationModule, 'setFloatingBallPopupOpen');
    const startSectionPicker = optionalExport<() => unknown>(translationModule, 'startSectionTranslationPicker');
    const subscribeFloatingBallHidden = optionalExport<(listener: (hidden: boolean) => void) => () => void>(translationModule, 'subscribeFloatingBallHiddenForPage');
    const subscribeFullPageProgress = optionalExport<(listener: () => void) => () => void>(translationModule, 'subscribeFullPageTranslationProgress');
    const subscribeStoreConfig = optionalExport<(listener: () => void) => () => void>(configModule, 'subscribeConfig');
    const patchStoreConfig = optionalExport<(patch: Record<string, unknown>) => Promise<unknown>>(configModule, 'requestConfigPatch');

    const readPageState = () => {
        const href = currentHref();
        const domain = normalizeSiteHostname(href) || null;
        const paused = configModule.config.on === false;
        const siteDisabled = Boolean(domain) && isExtensionDisabledOnSite(href, configModule.config.disabledExtensionDomains);
        const alwaysTranslateSite = Boolean(domain) && resolveSiteAutoTranslateState(href, {
            on: true,
            autoTranslate: configModule.config.autoTranslate === true,
            alwaysTranslateDomains: configModule.config.alwaysTranslateDomains,
            neverAutoTranslateDomains: configModule.config.neverAutoTranslateDomains,
            disabledExtensionDomains: [],
        }).shouldAutoTranslate;
        const floatingBallDisabledOnSite = Boolean(domain) && isFloatingBallDisabledOnSite(href, configModule.config.floatingBallDisabledDomains);
        const floatingBallHiddenForPage = typeof isFloatingBallHidden === 'function' && isFloatingBallHidden();
        const fullPageActive = translationModule.isFullPageTranslationActive();
        return {
            domain,
            uiLanguage: configModule.config.uiLanguage,
            paused,
            siteDisabled,
            alwaysTranslateSite,
            floatingBallDisabledOnSite,
            floatingBallHiddenForPage,
            floatingBallDisabledGlobally: configModule.config.disableFloatingBall === true,
            fullPageActive,
        };
    };

    const toggleCurrentPageTranslation = (): {success: boolean; reason?: 'paused' | 'site-disabled'; error?: string} => {
        if (translationModule.isFullPageTranslationActive()) {
            translationModule.restoreOriginalContent();
            return {success: true};
        }
        const state = readPageState();
        if (state.paused) {
            return {
                success: false,
                reason: 'paused',
                error: translate('userscript.pagePausedNotice', uiLanguage()),
            };
        }
        if (state.siteDisabled) {
            return {
                success: false,
                reason: 'site-disabled',
                error: translate('userscript.siteDisabledNotice', uiLanguage()),
            };
        }
        void translationModule.autoTranslateEnglishPage();
        return {success: true};
    };

    const startSectionTranslation = () => {
        const state = readPageState();
        if (state.paused) {
            safePageNotice(translate('userscript.pagePausedNotice', uiLanguage()), 'error', 'userscript-page-action');
            return {success: false, reason: 'paused'};
        }
        if (state.siteDisabled) {
            safePageNotice(translate('userscript.siteDisabledNotice', uiLanguage()), 'error', 'userscript-page-action');
            return {success: false, reason: 'site-disabled'};
        }
        if (typeof startSectionPicker === 'function') {
            startSectionPicker();
            return {success: true};
        }
        return {success: false};
    };

    const synchronizeCountProjection = async () => {
        const count = await getUserscriptConfigCount();
        if (configModule.config.count === count) return;
        configModule.config.count = count;
        await configModule.saveConfig(configModule.config);
    };

    const closeQuickPanel = (restoreFocus = false) => {
        quickPanelModule.closeUserscriptQuickPanel?.(restoreFocus);
    };

    const openSettings = (options?: string | {section?: string; service?: string; newTab?: boolean}) => {
        closeQuickPanel(false);
        void settingsModule.openUserscriptSettings(ctx, options).catch((error) => {
            console.error('[FluentRead userscript] 打开设置页失败', error);
        });
        void synchronizeCountProjection()
            .catch((error) => console.error('[FluentRead userscript] 同步翻译计数失败', error));
    };

    const openQuickPanel = (toggle = false) => {
        if (settingsPage) {
            openSettings();
            return;
        }
        if (settingsModule.isUserscriptSettingsOpen?.()) {
            settingsModule.closeUserscriptSettings();
        }
        const anchorElement = typeof getFloatingBallAnchor === 'function' ? getFloatingBallAnchor() : null;
        const openFn = toggle
            ? quickPanelModule.toggleUserscriptQuickPanel
            : quickPanelModule.openUserscriptQuickPanel;
        if (typeof openFn !== 'function') {
            openSettings();
            return;
        }
        void openFn(ctx, {
            anchorElement,
            onOpenOptions: (opts) => openSettings(opts),
            onStartSectionTranslation: () => {
                startSectionTranslation();
            },
            onTogglePageTranslation: () => {
                const result = toggleCurrentPageTranslation();
                refreshMenu();
                return result;
            },
        }).catch((error) => {
            console.error('[FluentRead userscript] 打开快捷面板失败', error);
        });
        void synchronizeCountProjection()
            .catch((error) => console.error('[FluentRead userscript] 同步翻译计数失败', error));
    };

    const openSettingsEvent = (event?: Event) => {
        const detail = event instanceof CustomEvent && event.detail && typeof event.detail === 'object'
            ? event.detail as {section?: unknown; service?: unknown; newTab?: unknown}
            : undefined;
        if (detail) {
            openSettings({
                section: typeof detail.section === 'string' ? detail.section : undefined,
                service: typeof detail.service === 'string' ? detail.service : undefined,
                newTab: detail.newTab === true ? true : undefined,
            });
            return;
        }
        openSettings();
    };
    const closeSettings = () => settingsModule.closeUserscriptSettings();

    const restoreFloatingBall = async (includeConfigPatch = false): Promise<void> => {
        if (typeof restoreFloatingBallNow === 'function') restoreFloatingBallNow();
        if (!includeConfigPatch) return;
        const state = readPageState();
        const patch: Record<string, unknown> = {};
        if (state.floatingBallDisabledGlobally) patch.disableFloatingBall = false;
        if (state.domain && state.floatingBallDisabledOnSite) {
            const href = currentHref();
            patch.floatingBallDisabledDomains = normalizeFloatingBallDisabledDomains(configModule.config.floatingBallDisabledDomains)
                .filter((item) => matchSiteRuleSpecificity(href, item) === 0);
        }
        if (Object.keys(patch).length > 0 && typeof patchStoreConfig === 'function') {
            await patchStoreConfig(patch);
        }
    };

    let menuToggleRevision = 0;
    let siteToggleRevision = 0;
    let menuController: ReturnType<typeof createUserscriptMenuController> | undefined;
    let cancelIdleMaintenance: (() => void) | undefined;
    let runtimeDisposed = false;
    const refreshMenu = () => {
        if (runtimeDisposed) return;
        renderWithUiLanguageBundle(configModule.config.uiLanguage, () => {
            if (!runtimeDisposed) menuController?.refresh();
        });
    };

    setUserscriptPageStateBridge({
        readPageState,
        restoreFloatingBall: async (includeConfigPatch = false) => {
            await restoreFloatingBall(includeConfigPatch);
            refreshMenu();
        },
        subscribeUiLanguage: (listener: () => void) => {
            if (typeof subscribeStoreConfig !== 'function') return () => undefined;
            let lastLanguage = configModule.config.uiLanguage;
            return subscribeStoreConfig(() => {
                if (configModule.config.uiLanguage === lastLanguage) return;
                lastLanguage = configModule.config.uiLanguage;
                listener();
            });
        },
    });

    const unsubscribeQuickPanelOpen = quickPanelModule.subscribeUserscriptQuickPanelOpen?.((open) => {
        setFloatingBallPopupOpen?.(open);
    });

    const toggleTranslationListener = (
        message: any,
        _sender: unknown,
        sendResponse: (response?: unknown) => void,
    ) => {
        if (message?.type === 'userscriptTogglePageTranslation') {
            const result = toggleCurrentPageTranslation();
            refreshMenu();
            sendResponse(result);
            return true;
        }
        if (message?.type === 'userscriptCloseQuickPanel') {
            closeQuickPanel(false);
            sendResponse({success: true});
            return true;
        }
        if (message?.type === 'userscriptGetPageState') {
            sendResponse({success: true, state: readPageState()});
            return true;
        }
        if (message?.type === 'userscriptRestoreFloatingBall') {
            void restoreFloatingBall(message.includeConfig === true)
                .then(() => {
                    refreshMenu();
                    sendResponse({success: true});
                })
                .catch((error) => {
                    sendResponse({success: false, error: error instanceof Error ? error.message : String(error)});
                });
            return true;
        }
        return false;
    };

    const unsubscribeMenuConfig = typeof subscribeStoreConfig === 'function'
        ? subscribeStoreConfig(() => refreshMenu())
        : undefined;
    const unsubscribeFloatingBallHidden = !settingsPage && typeof subscribeFloatingBallHidden === 'function'
        ? subscribeFloatingBallHidden(() => refreshMenu())
        : undefined;
    const unsubscribeFullPageProgress = !settingsPage && typeof subscribeFullPageProgress === 'function'
        ? subscribeFullPageProgress(() => refreshMenu())
        : undefined;
    const handleRouteChange = () => refreshMenu();

    const disposeRuntime = (pageLeaving = false) => {
        if (runtimeDisposed) return;
        runtimeDisposed = true;
        const ownedPagehideListener = pagehideListener;
        pagehideListener = undefined;
        const cleanup = [
            () => cancelIdleMaintenance?.(),
            () => window.removeEventListener('fluentread-userscript-open-settings', openSettingsEvent),
            () => window.removeEventListener('fluentread-userscript-close-settings', closeSettings),
            () => document.removeEventListener('fluentread-route-change', handleRouteChange),
            () => {if (ownedPagehideListener) window.removeEventListener('pagehide', ownedPagehideListener);},
            () => browser.runtime.onMessage.removeListener(toggleTranslationListener),
            () => unsubscribeQuickPanelOpen?.(),
            () => unsubscribeMenuConfig?.(),
            () => unsubscribeFloatingBallHidden?.(),
            () => unsubscribeFullPageProgress?.(),
            () => menuController?.dispose(),
            () => setUserscriptPageStateBridge(null),
            () => {
                try {closeQuickPanel(false);}
                catch (error) {console.error('[FluentRead userscript] 关闭快捷面板失败', error);}
            },
            () => {
                try {closeSettings();}
                catch (error) {console.error('[FluentRead userscript] 关闭设置面板失败', error);}
            },
            () => ctx.invalidate(),
        ];
        // pagehide 的计数 flush 可能还在等待 GM 存储；离页时保留同页消息处理器，
        // 直到脚本沙箱随文档销毁，避免把最后一批增量送进空适配器。
        if (!pageLeaving) cleanup.push(() => resetPlatformMessageHandler());
        let failed = false;
        let firstError: unknown;
        for (const stop of cleanup) {
            try {stop();} catch (error) {
                if (!failed) {failed = true; firstError = error;}
            }
        }
        if (failed) throw firstError;
    };
    disposeUserscriptRuntime = disposeRuntime;

    setPlatformMessageHandler(platformModule.createPlatformMessageHandler({
        openOptionsPage: (options) => openSettings(options),
        openQuickPanel: () => openQuickPanel(true),
        toggleCurrentPageTranslation: () => {
            const result = toggleCurrentPageTranslation();
            refreshMenu();
            return result;
        },
        startSectionTranslation: () => startSectionTranslation(),
        isSettingsOpen: () => settingsModule.isUserscriptSettingsOpen?.() === true,
    }));

    window.addEventListener('fluentread-userscript-open-settings', openSettingsEvent);
    window.addEventListener('fluentread-userscript-close-settings', closeSettings);
    document.addEventListener('fluentread-route-change', handleRouteChange);

    if (!settingsPage) browser.runtime.onMessage.addListener(toggleTranslationListener);

    menuController = createUserscriptMenuController(
        () => {
            const state = readPageState();
            return {
                settingsPage,
                uiLanguage: configModule.config.uiLanguage,
                enabled: !state.paused,
                fullPageActive: state.fullPageActive,
                siteDomain: state.domain,
                siteDisabled: state.siteDisabled,
                floatingBallHidden: state.floatingBallHiddenForPage || state.floatingBallDisabledOnSite || state.floatingBallDisabledGlobally,
            };
        },
        {
            openQuickPanel: () => openQuickPanel(false),
            openSettings: () => openSettings(),
            togglePageTranslation: () => {
                const result = toggleCurrentPageTranslation();
                refreshMenu();
                if (!result.success && result.error) {
                    safePageNotice(result.error, 'error', 'userscript-page-action');
                }
            },
            toggleSiteDisabled: () => {
                const state = readPageState();
                if (!state.domain) return;
                const href = currentHref();
                const revision = ++siteToggleRevision;
                const current = normalizeDisabledExtensionDomains(configModule.config.disabledExtensionDomains);
                const matched = findBestSiteRuleMatch(href, current);
                const nextDisabled = matched === null;
                const targetPattern = matched ? matched.pattern : state.domain;
                const nextDomains = nextDisabled
                    ? [...current, targetPattern]
                    : current.filter((item) => item !== targetPattern);
                void configModule.requestConfigPatch({disabledExtensionDomains: nextDomains})
                    .then(() => {
                        if (revision !== siteToggleRevision || ctx.isInvalid) return;
                        refreshMenu();
                        safePageNotice(
                            translate(
                                nextDisabled ? 'userscript.siteDisabledFeedback' : 'userscript.siteEnabledFeedback',
                                uiLanguage(),
                                {domain: targetPattern},
                            ),
                            'success',
                            'userscript-site-toggle',
                        );
                    })
                    .catch(() => {
                        if (revision !== siteToggleRevision || ctx.isInvalid) return;
                        safePageNotice(translate('userscript.toggleUnconfirmed', uiLanguage()), 'error', 'userscript-site-toggle');
                    });
            },
            restoreFloatingBall: () => {
                void restoreFloatingBall(true)
                    .then(() => {
                        refreshMenu();
                        safePageNotice(translate('userscript.floatingBallRestoredNotice', uiLanguage()), 'success', 'userscript-floating-ball-hidden');
                    })
                    .catch(() => {
                        if (!ctx.isInvalid) safePageNotice(translate('userscript.toggleUnconfirmed', uiLanguage()), 'error', 'userscript-floating-ball-hidden');
                    });
            },
            toggleEnabled: () => {
                const revision = ++menuToggleRevision;
                const nextEnabled = !configModule.config.on;
                // 通过权威 patch 通知页面生命周期；不能把临时暂停写成各功能偏好。
                void configModule.requestConfigPatch({on: nextEnabled})
                    .then(() => {
                        if (revision !== menuToggleRevision || ctx.isInvalid) return;
                        refreshMenu();
                        safePageNotice(
                            translate(nextEnabled ? 'userscript.resumedFeedback' : 'userscript.pausedFeedback', uiLanguage()),
                            'success',
                            'userscript-toggle',
                        );
                    })
                    .catch(() => {
                        if (revision !== menuToggleRevision || ctx.isInvalid) return;
                        console.error('[FluentRead userscript] 启停设置结果未确认，请检查设置。');
                        safePageNotice(translate('userscript.toggleUnconfirmed', uiLanguage()), 'error', 'userscript-toggle');
                    });
            },
            clearCache: () => {
                void browser.runtime.sendMessage({type: 'clearTranslationCache'})
                    .then((response: unknown) => {
                        if (ctx.isInvalid) return;
                        const ok = response && typeof response === 'object' && 'success' in response && (response as {success?: unknown}).success === true;
                        safePageNotice(
                            translate(ok ? 'userscript.cacheClearedNotice' : 'userscript.cacheClearFailedNotice', uiLanguage()),
                            ok ? 'success' : 'error',
                            'userscript-cache',
                        );
                    })
                    .catch(() => {
                        if (!ctx.isInvalid) safePageNotice(translate('userscript.cacheClearFailedNotice', uiLanguage()), 'error', 'userscript-cache');
                    });
            },
        },
    );
    menuController.refresh();

    // 单页 userscript 没有扩展 content-script 的自动销毁钩子，离页时显式释放监听器和 Shadow UI。
    pagehideListener = (event) => {
        // BFCache 往返由共享 pageLifecycle 暂停/恢复；只有真正离页才销毁沙箱运行时。
        if (!event.isTrusted || event.persisted) return;
        disposeUserscriptRuntime = undefined;
        const disposeBridge = disposeShadowAndRouteBridge;
        disposeShadowAndRouteBridge = undefined;
        for (const stop of [() => disposeRuntime(true), disposeBridge]) {
            try {stop?.();}
            catch (error) {console.error('[FluentRead userscript] 离页清理失败', error);}
        }
    };
    window.addEventListener('pagehide', pagehideListener);

    await waitForDocumentBody();
    if (settingsPage) {
        openSettings();
        return;
    }

    await contentModule.default.main(ctx as never);
    refreshMenu();
    cancelIdleMaintenance = scheduleThrottledCacheMaintenance(
        () => runtimeDisposed || ctx.isInvalid,
        () => {
            void browser.runtime.sendMessage({type: 'userscriptCacheMaintenance'}).catch(() => undefined);
        },
    );
}

void bootstrap().catch((error) => {
    const cleanup = [disposeUserscriptRuntime, disposeShadowAndRouteBridge];
    disposeUserscriptRuntime = undefined;
    disposeShadowAndRouteBridge = undefined;
    for (const stop of cleanup) {
        try {stop?.();}
        catch (cleanupError) {console.error('[FluentRead userscript] 初始化清理失败', cleanupError);}
    }
    globalThis.__fluentReadUserscriptBootstrapped = false;
    console.error('[FluentRead userscript] 初始化失败', error);
});
