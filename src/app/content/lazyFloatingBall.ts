/**
 * @file src/app/content/lazyFloatingBall.ts
 * 文件职责：为内容脚本组合根提供悬浮球功能的按需动态加载包装，在悬浮球被全局或站点禁用时彻底零 Vue、零组件与零样式冷启动解析。
 * 主要内容：在未加载悬浮球模块前以纯域名规则同步响应 isFloatingBallAllowedOnPage 及只读查询，维护临时隐藏订阅桥接，仅在悬浮球实际启用并请求挂载时动态导入 floating-ball/public 并以代次守卫阻止卸载后的迟到挂载。
 * 模块边界：仅协调悬浮球模块按需加载与桥接转发，不直接渲染 Shadow DOM、不导入 Vue 或 FloatingBall.vue，也不持有翻译业务逻辑。
 */
import type {ContentScriptContext} from 'wxt/utils/content-script-context';
import {isFloatingBallDisabledOnSite} from '@/src/core/site-rules/domain';
import {config} from '@/src/services/config/store';
import type {FloatingBallHighlightPort} from '@/src/features/floating-ball/public';

type FloatingBallPublic = typeof import('@/src/features/floating-ball/public');

let loadedModule: FloatingBallPublic | null = null;
let loadingPromise: Promise<FloatingBallPublic> | null = null;
let mountGeneration = 0;
let pendingPopupOpen: boolean | undefined;
const pendingHiddenListeners = new Set<(hidden: boolean) => void>();
const activeHiddenUnsubscribes = new Map<(hidden: boolean) => void, () => void>();

function loadFloatingBallModule(): Promise<FloatingBallPublic> {
    if (!loadingPromise) {
        loadingPromise = import('@/src/features/floating-ball/public').then((mod) => {
            loadedModule = mod;
            if (pendingPopupOpen !== undefined) {
                mod.setFloatingBallPopupOpen(pendingPopupOpen);
                pendingPopupOpen = undefined;
            }
            for (const listener of pendingHiddenListeners) {
                activeHiddenUnsubscribes.set(listener, mod.subscribeFloatingBallHiddenForPage(listener));
            }
            return mod;
        }).finally(() => {
            loadingPromise = null;
        });
    }
    return loadingPromise;
}

export function isFloatingBallAllowedOnPage(
    href: string = typeof location === 'undefined' ? '' : location.href,
): boolean {
    if (loadedModule) return loadedModule.isFloatingBallAllowedOnPage(href);
    return !isFloatingBallDisabledOnSite(href, config.floatingBallDisabledDomains);
}

export function isFloatingBallHiddenForPage(): boolean {
    return loadedModule ? loadedModule.isFloatingBallHiddenForPage() : false;
}

export function subscribeFloatingBallHiddenForPage(listener: (hidden: boolean) => void): () => void {
    if (loadedModule) return loadedModule.subscribeFloatingBallHiddenForPage(listener);
    pendingHiddenListeners.add(listener);
    return () => {
        pendingHiddenListeners.delete(listener);
        const stop = activeHiddenUnsubscribes.get(listener);
        if (stop) {
            activeHiddenUnsubscribes.delete(listener);
            stop();
        }
    };
}

export function restoreFloatingBallForPage(): void {
    loadedModule?.restoreFloatingBallForPage();
}

export function setFloatingBallPopupOpen(open: boolean): void {
    if (loadedModule) {
        loadedModule.setFloatingBallPopupOpen(open);
        return;
    }
    pendingPopupOpen = open;
}

export function getFloatingBallAnchorElement(): HTMLElement | null {
    return loadedModule ? loadedModule.getFloatingBallAnchorElement() : null;
}

export function mountFloatingBall(
    ctx?: ContentScriptContext,
    highlightPort?: FloatingBallHighlightPort,
): Promise<unknown> | null | undefined {
    if (loadedModule) return loadedModule.mountFloatingBall(ctx, highlightPort);
    if (config.disableFloatingBall || !isFloatingBallAllowedOnPage()) return null;
    if (!ctx || ctx.isInvalid) return undefined;
    const generation = ++mountGeneration;
    return loadFloatingBallModule().then((mod) => {
        if (generation !== mountGeneration || ctx.isInvalid || config.disableFloatingBall || !isFloatingBallAllowedOnPage()) {
            return null;
        }
        return mod.mountFloatingBall(ctx, highlightPort);
    });
}

export function unmountFloatingBall(): void {
    mountGeneration += 1;
    loadedModule?.unmountFloatingBall();
}
