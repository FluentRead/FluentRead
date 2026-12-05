/**
 * @file src/app/background/requestHeaderRuntime.ts
 * 文件职责：在扩展后台装配按域名移除请求头的配置与网络同步屏障。
 * 主要内容：自动装配 B站官方 API 的 Origin 兼容规则与免费访客接口（有道多语网页/Mirai）的临时会话规则，启动及配置变化时更新动态规则；仅对依赖请求头移除规则的目标主机在安装失败时阻断请求，其余无关服务在 Safari 等环境 DNR 失败时记录警告并放行。
 * 模块边界：仅在后台启动时调用；沿用 runtimeFetch 端口，不改变 userscript transport，不在 JS 层伪造 forbidden headers。
 */
import {config, configReady, subscribeConfig} from '@/src/services/config/store';
import {createRequestHeaderRulesSynchronizer} from '@/src/platform/browser/requestHeaderRules';
import {BILIBILI_FREE_TRANSLATION_DOMAIN} from '@/src/core/config/freeTranslation';
import {setRuntimeFetch} from '@/src/platform/http/runtime';
import {createFreeGuestFetch} from '@/src/platform/http/freeGuestHeaders';

function requestHostname(input: RequestInfo | URL): string {
    try { return new URL(input instanceof Request ? input.url : String(input)).hostname.toLowerCase(); }
    catch { return ''; }
}

export function installRequestHeaderRuntime(): void {
    const extensionDomain = new URL(browser.runtime.getURL('')).hostname;
    const sync = createRequestHeaderRulesSynchronizer(browser.declarativeNetRequest, extensionDomain);
    const fetch = createFreeGuestFetch(browser.declarativeNetRequest, extensionDomain, (input, init) => globalThis.fetch(input, init));
    let activeSync: Promise<void> | null = null;
    let syncedRulesRef: unknown;
    // 官方 API 拒绝扩展 Origin；固定规则只作用于本扩展向该精确域名的请求。
    // 稳态下按配置引用与成功状态缓存同步 Promise，避免每次 runtimeFetch 重复分配数组、归一化与 JSON.stringify。
    const refresh = (force = false): Promise<void> => {
        if (!force && activeSync && syncedRulesRef === config.requestHeaderRules) return activeSync;
        const rulesRef = config.requestHeaderRules;
        const operation = sync.sync([
            ...(browser.declarativeNetRequest ? [{domain: BILIBILI_FREE_TRANSLATION_DOMAIN, removeOrigin: true, removeReferer: false}] : []),
            ...rulesRef,
        ]);
        syncedRulesRef = rulesRef;
        activeSync = operation;
        void operation.catch(() => {
            if (activeSync === operation) activeSync = null;
        });
        return operation;
    };
    void configReady.then(() => {
        subscribeConfig(() => { void refresh(true).catch(() => console.warn('[FluentRead] 请求头规则更新失败；下次请求将重试。')); });
        return refresh(true);
    }).catch(() => console.warn('[FluentRead] 请求头规则更新失败；下次请求将重试。'));
    setRuntimeFetch(async (input, init) => {
        await configReady;
        try {
            await refresh();
        } catch (error) {
            const host = requestHostname(input);
            const required = host === BILIBILI_FREE_TRANSLATION_DOMAIN
                || config.requestHeaderRules.some(rule => (rule.removeOrigin || rule.removeReferer) && rule.domain.toLowerCase() === host);
            if (required) throw error;
            console.warn('[FluentRead] 请求头规则更新失败；已放行不依赖该规则的请求。');
        }
        return fetch(input, init);
    });
}
