/**
 * @file src/app/content/safariRouteWatcher.ts
 * 文件职责：在 Safari MV2 等不支持主世界内容脚本（world: MAIN）的运行环境中，从隔离世界检测 SPA 路由变化并派发统一事件。
 * 主要内容：优先监听标准 Navigation API 的 currententrychange 事件，同时通过 popstate、hashchange 与用户点击后的单次合并检查兜底，发现地址变化时派发 fluentread-route-change，不注入内联脚本也不建立常驻轮询定时器。
 * 模块边界：仅观察当前窗口地址并派发文档路由事件；不读取扩展配置、不修改宿主 history 对象，也不直接操作翻译会话。
 */

interface NavigationEventTarget {
    addEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: AddEventListenerOptions): void;
}

export interface SafariRouteWatcherWindow extends EventTarget {
    readonly location: {readonly href: string};
    readonly navigation?: NavigationEventTarget;
}

/** 仅在隔离世界内监听地址变更；严格遵守宿主页面 CSP，且无常驻定时器开销。 */
export function installSafariRouteWatcher(
    win: SafariRouteWatcherWindow,
    doc: Pick<Document, 'addEventListener' | 'dispatchEvent'>,
    signal: AbortSignal,
): void {
    if (signal.aborted) return;
    let lastHref = win.location.href;
    let pendingTimer: ReturnType<typeof setTimeout> | undefined;

    const clearPending = (): void => {
        if (pendingTimer === undefined) return;
        clearTimeout(pendingTimer);
        pendingTimer = undefined;
    };

    const syncHref = (dispatch: boolean): void => {
        const nextHref = win.location.href;
        if (nextHref === lastHref) return;
        lastHref = nextHref;
        if (dispatch) doc.dispatchEvent(new Event('fluentread-route-change'));
    };

    const checkRouteChange = (): void => syncHref(true);

    const scheduleClickCheck = (): void => {
        if (pendingTimer !== undefined) return;
        pendingTimer = setTimeout(() => {
            pendingTimer = undefined;
            checkRouteChange();
        }, 0);
    };

    win.navigation?.addEventListener('currententrychange', checkRouteChange, {signal});
    win.addEventListener('popstate', checkRouteChange, {signal});
    win.addEventListener('hashchange', checkRouteChange, {signal});
    doc.addEventListener('fluentread-route-change', () => syncHref(false), {signal});
    doc.addEventListener('click', scheduleClickCheck, {signal, capture: true, passive: true});
    signal.addEventListener('abort', clearPending, {once: true});
}
