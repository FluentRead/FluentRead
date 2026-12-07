/**
 * @file src/features/full-page-translation/content/wholePageTranslateBar.ts
 * 文件职责：管理「极简整页翻译」顶部轻量翻译条的惰性 Shadow DOM 挂载、全局进度/配置同步订阅，以及独立快捷键（默认 Alt+Shift+T）在内容页的监听与触发。
 * 主要内容：提供 mountWholePageTranslateBar、unmountWholePageTranslateBar、isWholePageTranslateBarMounted、triggerWholePageReplaceTranslation 与 installWholePageTranslateHotkey；仅在状态机判定顶部条可见时才惰性创建 Shadow UI，避免在未触发页面增加额外 DOM，卸载或路由变化时完整清理挂载节点、订阅与事件监听。
 * 模块边界：本文件负责浏览器 Shadow UI 生命周期与键盘事件接线，不直接渲染模板也不实现翻译引擎；状态流转归 wholePageTranslateState.ts，视觉组件归 ui/WholePageTranslateBar.vue，按键解析归 core/config/wholePageTranslate.ts。
 */
import type {ContentScriptContext} from 'wxt/utils/content-script-context';
import type {ShadowRootContentScriptUi} from 'wxt/utils/content-script-ui/shadow-root';
import {matchesWholePageTranslateHotkey} from '@/src/core/config/wholePageTranslate';
import {createVueShadowUi, type VueShadowMount} from '@/src/platform/shadow-ui';
import {config, subscribeConfig} from '@/src/services/config/store';
import {isTypingKeystroke} from '@/src/shared/dom/editingTarget';
import {cancelPointerSelectionSession} from '@/src/shared/dom/pointerSelectionSession';
import {getFullPageTranslationProgress, subscribeFullPageTranslationProgress} from '../progress';
import WholePageTranslateBar from '../ui/WholePageTranslateBar.vue';
import {prepareBrowserBuiltinTranslation} from './browserBuiltinTranslate';
import {
    autoTranslateEnglishPage,
    cancelPendingHoverTranslation,
    getFullPageTranslationFrameState,
    getFullPageTranslationSessionId,
    isFullPageTranslationActive,
    restoreOriginalContent,
    switchActiveFullPageDisplayMode,
} from './runtime';
import {
    getWholePageTranslateBarState,
    resetWholePageBarState,
    subscribeWholePageTranslateBarState,
    syncWholePageBarState,
    toggleWholePageReplaceTranslation,
    type WholePageTranslateActionPorts,
} from './wholePageTranslateState';

export const WHOLE_PAGE_BAR_HOST_ID = 'fluent-read-whole-page-bar-container';

let barContext: ContentScriptContext | null = null;
let barUi: ShadowRootContentScriptUi<VueShadowMount> | null = null;
let mountingPromise: Promise<void> | null = null;
let mountGeneration = 0;
let activeController = false;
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

function createActionPorts(): WholePageTranslateActionPorts {
    return {
        isFullPageActive: isFullPageTranslationActive,
        getSessionId: getFullPageTranslationSessionId,
        startFullPage: autoTranslateEnglishPage,
        restoreOriginal: restoreOriginalContent,
        switchDisplayMode: switchActiveFullPageDisplayMode,
        cancelPendingHover: cancelPendingHoverTranslation,
        getConfig: readConfigSnapshot,
        prepareBrowserBuiltin: prepareBrowserBuiltinTranslation,
    };
}

function ensureBarUiMounted(): Promise<void> | null {
    if (!activeController || !barContext || barContext.isInvalid || config.on === false) return null;
    if (barUi?.shadowHost && !barUi.shadowHost.isConnected) {
        const detached = barUi;
        barUi = null;
        detached.remove();
    }
    if (barUi) return Promise.resolve();
    if (mountingPromise) return mountingPromise;
    const generation = ++mountGeneration;
    let creation: ReturnType<typeof createVueShadowUi>;
    try {
        creation = createVueShadowUi(barContext, {
            name: 'fluent-read-whole-page-bar-ui',
            hostId: WHOLE_PAGE_BAR_HOST_ID,
            component: WholePageTranslateBar,
            zIndex: 2_147_483_646,
        });
    } catch (error) {
        console.error('[FluentRead] 极简整页翻译条挂载失败', error);
        return Promise.resolve();
    }
    const request = creation.then((created) => {
        if (generation !== mountGeneration || !activeController || config.on === false) {
            created.remove();
            return;
        }
        barUi = created;
    }).catch((error) => {
        console.error('[FluentRead] 极简整页翻译条挂载失败', error);
    }).finally(() => {
        if (generation === mountGeneration) {
            mountingPromise = null;
        }
    });
    mountingPromise = request;
    return request;
}

function syncFromCurrentRuntime(): void {
    const progress = getFullPageTranslationProgress();
    const frameState = getFullPageTranslationFrameState();
    const next = syncWholePageBarState(progress, frameState, readConfigSnapshot());
    if (next.visible) {
        void ensureBarUiMounted();
    }
}

/** 启动极简整页翻译条控制器；仅在顶条变为可见时惰性创建 Shadow UI。 */
export function mountWholePageTranslateBar(ctx?: ContentScriptContext): void {
    if (ctx) barContext = ctx;
    if (activeController) {
        syncFromCurrentRuntime();
        return;
    }
    activeController = true;
    unsubscribeProgress = subscribeFullPageTranslationProgress(syncFromCurrentRuntime);
    unsubscribeConfig = subscribeConfig(syncFromCurrentRuntime);
    unsubscribeState = subscribeWholePageTranslateBarState((next) => {
        if (next.visible) {
            void ensureBarUiMounted();
        }
    });
    syncFromCurrentRuntime();
}

/** 卸载极简整页翻译条控制器与 Shadow UI，释放所有订阅与状态。 */
export function unmountWholePageTranslateBar(): void {
    activeController = false;
    mountGeneration += 1;
    mountingPromise = null;
    unsubscribeProgress?.();
    unsubscribeProgress = null;
    unsubscribeConfig?.();
    unsubscribeConfig = null;
    unsubscribeState?.();
    unsubscribeState = null;
    if (barUi) {
        const current = barUi;
        barUi = null;
        current.remove();
    }
    resetWholePageBarState(config.to);
}

/** 返回顶部翻译条控制器是否已挂载。 */
export function isWholePageTranslateBarMounted(): boolean {
    return activeController;
}

/** 以编程方式触发一次极简整页翻译切换（供快捷键与命令面板复用）。 */
export function triggerWholePageReplaceTranslation(): boolean {
    cancelPointerSelectionSession();
    const result = toggleWholePageReplaceTranslation(createActionPorts());
    if (getWholePageTranslateBarState().visible) {
        void ensureBarUiMounted();
    }
    return result;
}

export interface WholePageHotkeyOptions {
    readonly isSiteDisabled: () => boolean;
    readonly shouldReserveSelectionShortcut?: (event: KeyboardEvent) => boolean;
    readonly onTriggered?: () => void;
}

/** 在当前文档注册极简整页翻译独立快捷键监听，遵循编辑区与划词优先级避让。 */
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
        triggerWholePageReplaceTranslation();
    }, {signal, capture: true});
}
