/**
 * @file src/features/full-page-translation/ui/wholePageBarPublic.ts
 * 文件职责：为扩展内容应用提供「极简整页翻译」顶部轻量翻译条与独立快捷键的按需动态加载公共出口，在空闲或未启用顶部条的网页上零静态引入 Vue 组件与全文引擎。
 * 主要内容：静态直接转发纯内存状态查询与重置；快捷键仅注册轻量 keydown 判定，真正挂载顶部条或按键触发替换翻译时才动态导入 wholePageTranslateBar，并用代次守卫拦截卸载后的迟到挂载。
 * 模块边界：仅提供稳定 UI 装配、热键入口与按需加载调度，不直接创建 Shadow DOM 或实现翻译引擎；状态机归 content/wholePageTranslateState，视觉与生命周期归 content/wholePageTranslateBar。
 */
import type {ContentScriptContext} from 'wxt/utils/content-script-context';
import {matchesWholePageTranslateHotkey} from '@/src/core/config/wholePageTranslate';
import {config, subscribeConfig} from '@/src/services/config/store';
import {isTypingKeystroke} from '@/src/shared/dom/editingTarget';
import {getFullPageTranslationProgress, subscribeFullPageTranslationProgress} from '../progress';
import {
    getWholePageTranslateBarState,
    resetWholePageBarState,
    subscribeWholePageTranslateBarState,
    syncWholePageBarState,
} from '../content/wholePageTranslateState';
import type {WholePageHotkeyOptions} from '../content/wholePageTranslateBar';

export {getWholePageTranslateBarState, resetWholePageBarState};
export type {WholePageHotkeyOptions};

type WholePageBarModule = typeof import('../content/wholePageTranslateBar');

let loadedBar: WholePageBarModule | null = null;
let loadingBar: Promise<WholePageBarModule> | null = null;
let barContext: ContentScriptContext | null = null;
let mountGeneration = 0;
let realizingGeneration = -1;
let activeController = false;
let syncing = false;
let unsubscribeProgress: (() => void) | null = null;
let unsubscribeConfig: (() => void) | null = null;
let unsubscribeState: (() => void) | null = null;

function readConfigSnapshot() {
    return {
        on: config.on !== false,
        to: config.to,
        wholePageTranslateBarVisibility: config.wholePageTranslateBarVisibility,
        wholePageTranslateEngine: config.wholePageTranslateEngine,
        wholePageTranslateFallback: config.wholePageTranslateFallback,
    };
}

function loadWholePageBar(): Promise<WholePageBarModule> {
    if (!loadingBar) {
        loadingBar = import('../content/wholePageTranslateBar').then((mod) => {
            loadedBar = mod;
            return mod;
        }).finally(() => {
            loadingBar = null;
            realizingGeneration = -1;
        });
    }
    return loadingBar;
}

function detachPreloadSubscriptions(): void {
    unsubscribeProgress?.();
    unsubscribeProgress = null;
    unsubscribeConfig?.();
    unsubscribeConfig = null;
    unsubscribeState?.();
    unsubscribeState = null;
}

function realizeWholePageBar(ctx: ContentScriptContext): Promise<void> {
    if (loadingBar && realizingGeneration === mountGeneration) return loadingBar.then(() => undefined);
    const generation = ++mountGeneration;
    realizingGeneration = generation;
    return loadWholePageBar().then((mod) => {
        if (generation !== mountGeneration || !activeController || ctx.isInvalid) return;
        detachPreloadSubscriptions();
        mod.mountWholePageTranslateBar(ctx);
    });
}

function syncFromCurrentRuntime(): Promise<void> {
    const progress = getFullPageTranslationProgress();
    syncing = true;
    const next = (() => {
        try {
            return syncWholePageBarState(progress, {sessionId: progress.active ? progress.sessionId : null}, readConfigSnapshot());
        } finally {
            syncing = false;
        }
    })();
    if (next.visible && barContext && !barContext.isInvalid) {
        return realizeWholePageBar(barContext);
    }
    return Promise.resolve();
}

export function isWholePageTranslateBarMounted(): boolean {
    return activeController || loadedBar?.isWholePageTranslateBarMounted() === true;
}

export function mountWholePageTranslateBar(ctx: ContentScriptContext): Promise<void> {
    barContext = ctx;
    if (loadedBar) {
        activeController = true;
        detachPreloadSubscriptions();
        loadedBar.mountWholePageTranslateBar(ctx);
        return Promise.resolve();
    }
    if (!activeController) {
        activeController = true;
        unsubscribeProgress = subscribeFullPageTranslationProgress(() => { void syncFromCurrentRuntime(); });
        unsubscribeConfig = subscribeConfig(() => { void syncFromCurrentRuntime(); });
        unsubscribeState = subscribeWholePageTranslateBarState((next) => {
            if (!syncing && next.visible && barContext && !barContext.isInvalid) {
                void realizeWholePageBar(barContext);
            }
        });
    }
    return syncFromCurrentRuntime();
}

export function unmountWholePageTranslateBar(): void {
    activeController = false;
    barContext = null;
    mountGeneration += 1;
    realizingGeneration = -1;
    detachPreloadSubscriptions();
    loadedBar?.unmountWholePageTranslateBar();
}

export function triggerWholePageReplaceTranslation(): boolean | Promise<boolean> {
    if (loadedBar) return loadedBar.triggerWholePageReplaceTranslation();
    return loadWholePageBar()
        .then((mod) => mod.triggerWholePageReplaceTranslation())
        .catch(() => false);
}

/** 在当前文档注册极简整页翻译独立快捷键监听，未按键时不加载 Vue 翻译条与全文引擎。 */
export function installWholePageTranslateHotkey(
    signal: AbortSignal,
    options: WholePageHotkeyOptions,
): void {
    document.addEventListener('keydown', (event) => {
        if (!event.isTrusted || event.repeat) return;
        if (config.on === false || config.wholePageTranslateEnabled !== true || options.isSiteDisabled()) return;
        if (isTypingKeystroke(event, document) || options.shouldReserveSelectionShortcut?.(event)) return;
        if (!matchesWholePageTranslateHotkey(event, config.wholePageTranslateHotkey, config.customWholePageTranslateHotkey)) return;
        event.preventDefault();
        event.stopPropagation();
        options.onTriggered?.();
        void Promise.resolve(triggerWholePageReplaceTranslation()).catch(() => undefined);
    }, {signal, capture: true});
}
