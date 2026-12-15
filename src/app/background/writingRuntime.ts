/**
 * @file src/app/background/writingRuntime.ts
 * 文件职责：将写作后台接入已有配置、模型用量与浏览器生命周期。
 * 主要内容：装配流式端口与生成运行时；顶层页面在 tab.url 缺失时安全回退 sender.url，有 tab.url 时校验同源路由；仅在顶层路由 origin+pathname 实际变化时取消标签任务，忽略子 frame 加载与 Gmail/GitHub 查询参数或哈希变更（同址重载由端口断开自动中止）；等待 configReady 完成水合后再建立配置基线并订阅变更，避免 MV3 冷启动首次水合误取消首个在途写作请求，同时暴露非破坏性的 cancelAll 供外部取消在途任务，并在卸载时安全防泄漏地注销全部四类监听器。
 * 模块边界：只负责组合，不读取网页，不实现提示词和编辑器写回。
 */
import type {Config} from '@/src/core/config/model';
import {isWritingEligibleUrl} from '@/src/core/config/writing';
import browser from 'webextension-polyfill';
import {config, configReady, subscribeConfig} from '@/src/services/config/store';
import {isExtensionDisabledOnSite} from '@/src/core/site-rules/domain';
import {createWritingHandler, type WritingSender} from '@/src/features/writing-assistant/background';
import {createWritingRuntime} from '@/src/services/writing/runtime';
import {getModelUsageRepository} from '@/src/platform/storage/modelUsageRepository';
import {resolveWritingReadiness} from '@/src/core/config/writingReadiness';
import {getHarnessModelInputKey} from '@/src/services/harness/modelGateway';
import {resolveModelThinkingPreference} from '@/src/core/config/modelThinking';

function resolveWritingSenderUrl(sender: WritingSender): string {
    if (sender.frameId !== 0) {
        if (sender.tab?.url && !isWritingEligibleUrl(sender.tab.url)) return '';
        return sender.url || '';
    }
    if (sender.tab?.url === undefined) return sender.url || '';
    try {
        // MessageSender.url 可能仍是内容脚本初次注入时的地址，标签地址才反映 GitHub 页内导航后的当前路由。
        const page = new URL(sender.tab.url);
        return page.origin === new URL(sender.url || '').origin ? page.href : '';
    } catch { return ''; }
}

function routeKey(url: string): string {
    try {
        const parsed = new URL(url);
        return `${parsed.origin}${parsed.pathname}`;
    } catch {
        return url;
    }
}

export type WritingBackgroundRuntime = (() => void) & {cancelAll: () => void};

export function installWritingBackgroundRuntime(): WritingBackgroundRuntime {
    const tabRoutes = new Map<number, string>();
    const handler = createWritingHandler({
        extensionId: browser.runtime.id,
        optionsUrl: browser.runtime.getURL('options.html'),
        ready: configReady,
        eligibility: sender => {
            const resolvedUrl = resolveWritingSenderUrl(sender);
            if (!isWritingEligibleUrl(resolvedUrl)) return '写作助手仅支持常规网页（HTTP/HTTPS）';
            if (!config.on || !config.writing.enabled) return '写作助手已停用';
            const domains = [...config.disabledExtensionDomains, ...config.writing.disabledDomains];
            if (isExtensionDisabledOnSite(sender.url!, domains) || isExtensionDisabledOnSite(sender.tab?.url || '', domains)) {
                return '当前网站已禁用写作助手';
            }
            return undefined;
        },
        run: (request, signal, progress, _sender, onActivity) => {
            const generation = getModelUsageRepository().captureGeneration();
            return createWritingRuntime(() => config, event => {
                void getModelUsageRepository().recordMany([event], generation).catch(() => undefined);
            })(request, signal, progress, onActivity);
        },
    });

    const onConnect = (port: browser.Runtime.Port) => {
        const tabId = port.sender?.tab?.id;
        if (typeof tabId === 'number') {
            const currentUrl = port.sender?.tab?.url ?? port.sender?.url;
            if (currentUrl) tabRoutes.set(tabId, routeKey(currentUrl));
        }
        handler.connect(port);
    };

    const configurationKeys = (next: Config) => {
        const {service, model} = resolveWritingReadiness(next, false);
        const modelKey = getHarnessModelInputKey(next, service, model);
        const activeProvider = next.customOpenAIProviders.find(item => item.id === service);
        const providerSummary = activeProvider
            ? [activeProvider.id, activeProvider.endpoint, activeProvider.models]
            : null;
        return {
            general: JSON.stringify([
                next.on,
                next.to,
                next.writing.enabled,
                next.writing.language,
                next.writing.length,
                next.writing.tone,
                next.writing.customPrompt,
                next.writing.disabledDomains,
                next.disabledExtensionDomains,
                modelKey,
            ]),
            // 忠实翻译使用请求内冻结的语言和草稿，不读取语气、篇幅、默认要求或全局目标等无关偏好。
            translation: JSON.stringify([
                next.on,
                next.writing.enabled,
                next.writing.disabledDomains,
                next.disabledExtensionDomains,
                modelKey,
            ]),
            publicInputs: JSON.stringify([
                service,
                model,
                next.proxy[service] ?? '',
                providerSummary,
                resolveModelThinkingPreference(next.modelThinking, service, model),
                next.on,
                next.writing.enabled,
                next.writing.disabledDomains,
                next.disabledExtensionDomains,
            ]),
            publicSnapshot: JSON.stringify([
                next.on,
                next.to,
                next.service,
                next.model,
                next.customModel,
                next.proxy,
                next.modelThinking,
                next.writing,
                next.disabledExtensionDomains,
                next.customOpenAIProviders.map(item => [item.id, item.endpoint, item.models]),
            ]),
            target: next.to,
        };
    };

    let disposed = false;
    let unsubscribeConfig: (() => void) | undefined;
    void configReady.then(() => {
        if (disposed) return;
        let previous = configurationKeys(config);
        let revision = 0;
        unsubscribeConfig = subscribeConfig(next => {
            const current = configurationKeys(next);
            const prior = previous;
            previous = current;
            const ownerChanged = current.publicInputs !== prior.publicInputs;
            const snapshotChanged = current.publicSnapshot !== prior.publicSnapshot;
            const changed = current.general !== prior.general;
            if (!changed) {
                if (snapshotChanged) revision++;
                return;
            }
            const owner = ++revision;
            if (current.translation !== prior.translation) {
                handler.cancelAll(
                    undefined,
                    !ownerChanged
                        ? () => {
                            const latest = configurationKeys(config);
                            return owner === revision
                                && latest.translation === current.translation
                                && latest.publicInputs === current.publicInputs;
                        }
                        : undefined,
                );
            } else {
                handler.cancelAll(request => request.intent !== 'translate' || (request.language === 'target' && current.target !== prior.target));
            }
        });
    }).catch(() => undefined);

    const onTabRemoved = (tabId: number) => {
        tabRoutes.delete(tabId);
        handler.cancelTab(tabId);
    };
    const onTabUpdated = (tabId: number, change: browser.Tabs.OnUpdatedChangeInfoType, tab?: browser.Tabs.Tab) => {
        if (change.url) {
            const nextRoute = routeKey(change.url);
            const prevRoute = tabRoutes.get(tabId);
            tabRoutes.set(tabId, nextRoute);
            if (prevRoute === undefined || prevRoute !== nextRoute) {
                handler.cancelTab(tabId);
            }
            return;
        }
        if (change.status === 'loading' && tab?.url) {
            const nextRoute = routeKey(tab.url);
            const prevRoute = tabRoutes.get(tabId);
            if (prevRoute !== undefined && prevRoute !== nextRoute) {
                tabRoutes.set(tabId, nextRoute);
                handler.cancelTab(tabId);
            }
        }
    };

    browser.runtime.onConnect.addListener(onConnect);
    browser.tabs.onRemoved.addListener(onTabRemoved);
    browser.tabs.onUpdated.addListener(onTabUpdated);

    const dispose = () => {
        disposed = true;
        browser.runtime.onConnect.removeListener(onConnect);
        browser.tabs.onRemoved.removeListener(onTabRemoved);
        browser.tabs.onUpdated.removeListener(onTabUpdated);
        unsubscribeConfig?.();
        unsubscribeConfig = undefined;
        tabRoutes.clear();
        handler.cancelAll();
    };
    return Object.assign(dispose, {cancelAll: () => handler.cancelAll()});
}
