/**
 * @file src/features/hover-translation/content/index.ts
 * 文件职责：实现悬浮翻译内容手势 feature 的挂载入口，统一绑定带 isTrusted 守卫的键盘、指针、触摸、滚动及配置订阅监听并在中止时完整清理。
 * 主要内容：转发 hoverHotkeyMatch 的契约与按键匹配工具，通过 mountHoverTranslationContentFeature 创建 HoverGestureController 实例并按职责分块注册文档与窗口监听。
 * 模块边界：仅负责内容脚本生命周期挂载与事件信任边界入口，不直接实现手势状态机细节（归属 hoverGestureController.ts）或按键解析算法（归属 hoverHotkeyMatch.ts）。
 */
import {subscribeDocumentPointer} from '@/src/shared/dom/pointerTracker';
import {HoverGestureController} from './hoverGestureController';
import {
    matchesPressedHotkeyParts,
    normalizeHoverHotkeyParts,
    type HoverTranslationContentConfig,
    type HoverTranslationContentDependencies,
    type HoverTranslationGestureConstants,
    type HoverTranslationInvocation,
} from './hoverHotkeyMatch';

export {
    matchesPressedHotkeyParts,
    normalizeHoverHotkeyParts,
    type HoverTranslationContentConfig,
    type HoverTranslationContentDependencies,
    type HoverTranslationGestureConstants,
    type HoverTranslationInvocation,
};

function bindLifecycleAndPointerResetListeners(
    controller: HoverGestureController,
    rootDocument: Document,
    rootWindow: Window,
    signal: AbortSignal,
    onPointerMoveObserved: () => void,
): void {
    subscribeDocumentPointer(rootDocument, rootWindow, {
        onMove: (event) => {
            if (event.pointerType !== 'touch') {
                onPointerMoveObserved();
                controller.handleMouseMove(event);
            } else {
                controller.handlePointerMove(event);
            }
        },
        onClear: (reason) => {
            if (reason === 'mouseout') {
                controller.invalidatePointerGesture();
            } else if (reason === 'blur' || reason === 'visibility') {
                controller.clearPointerTarget();
                controller.cancelAndResetHoverHotkeyState();
            }
        },
    }, signal);
    rootDocument.addEventListener('selectionchange', controller.handleSelectionChange, {signal});
    rootDocument.addEventListener('focusin', controller.cancelAndResetHoverHotkeyState, {signal, capture: true});
    rootDocument.addEventListener('compositionstart', controller.cancelAndResetHoverHotkeyState, {signal, capture: true});

    rootWindow.addEventListener('pagehide', controller.invalidatePointerGesture, {signal});
    rootWindow.addEventListener('popstate', controller.invalidateRouteGesture, {signal});
    rootWindow.addEventListener('hashchange', controller.invalidateRouteGesture, {signal});
    rootDocument.addEventListener('fluentread-route-change', controller.invalidateRouteGesture, {signal});
    rootDocument.addEventListener('contextmenu', event => {
        if (event.isTrusted) controller.cancelAndResetHoverHotkeyState();
    }, {signal, capture: true});
    rootDocument.addEventListener('pointerenter', event => {
        if (event.isTrusted && event.pointerType === 'mouse') controller.rememberMousePosition(event);
    }, {signal, passive: true});
    rootDocument.addEventListener('mouseover', event => {
        if (signal.aborted || !event.isTrusted) return;
        controller.handleMouseOver(event);
    }, {signal, passive: true});
    rootDocument.addEventListener('mouseleave', event => {
        if (event.isTrusted) controller.invalidatePointerGesture();
    }, {signal, passive: true});
    rootDocument.addEventListener('pointercancel', event => {
        if (event.isTrusted) controller.invalidatePointerGesture();
    }, {signal});
    rootDocument.addEventListener('touchcancel', event => {
        if (event.isTrusted) controller.invalidatePointerGesture();
    }, {signal});
    rootDocument.addEventListener('scroll', event => {
        if (!event.isTrusted) return;
        controller.handleScroll();
    }, {signal, capture: true, passive: true});
    rootWindow.addEventListener('wheel', event => {
        if (event.isTrusted) controller.cancelPointerInteraction();
    }, {signal, capture: true, passive: true});
    rootDocument.addEventListener('dragstart', event => {
        if (event.isTrusted) controller.cancelPointerInteraction();
    }, {signal, capture: true, passive: true});
}

function bindGestureTriggerListeners(
    controller: HoverGestureController,
    rootDocument: Document,
    rootWindow: Window,
    signal: AbortSignal,
    mouseMoveSignal: AbortSignal,
): void {
    rootWindow.addEventListener('keydown', event => {
        if (!event.isTrusted) return;
        controller.handleKeyDown(event);
    }, {signal, capture: true});
    rootDocument.addEventListener('pointerdown', event => {
        if (!event.isTrusted) return;
        controller.handlePointerDown(event);
    }, {signal, capture: true});
    rootWindow.addEventListener('keyup', event => {
        if (!event.isTrusted) return;
        controller.handleKeyUp(event);
    }, {signal, capture: true});
    // 真实浏览器首次收到可信 pointermove 后即自动卸载 mousemove，既消除双派发又兼容仅发 mousemove 的环境。
    rootDocument.addEventListener('mousemove', event => {
        if (!event.isTrusted) return;
        controller.handleMouseMove(event);
    }, {signal: mouseMoveSignal, capture: true, passive: true});
    rootDocument.addEventListener('touchstart', event => {
        if (!event.isTrusted) return;
        controller.handleTouchStart(event);
    }, {signal, capture: true, passive: true});
    rootDocument.addEventListener('dblclick', event => {
        if (!event.isTrusted) return;
        controller.handleDblClick(event);
    }, {signal, passive: true});
    rootDocument.addEventListener('mouseup', event => {
        if (!event.isTrusted) return;
        controller.cancelLongPress();
    }, {signal});
    rootDocument.addEventListener('mousedown', event => {
        if (!event.isTrusted) return;
        controller.handleMouseDown(event);
    }, {signal});
}

function hasActiveHoverHotkey(config: HoverTranslationContentConfig): boolean {
    return config.on !== false && Boolean(config.hotkey) && config.hotkey !== 'none';
}

export function mountHoverTranslationContentFeature(
    deps: HoverTranslationContentDependencies,
    signal: AbortSignal,
): () => void {
    if (signal.aborted) return () => {};
    const controller = new HoverGestureController(deps, signal);
    const mountActiveListeners = (targetSignal: AbortSignal) => {
        const mouseMoveController = new AbortController();
        targetSignal.addEventListener('abort', () => mouseMoveController.abort(), {once: true});
        bindLifecycleAndPointerResetListeners(
            controller,
            deps.document,
            deps.window,
            targetSignal,
            () => mouseMoveController.abort(),
        );
        bindGestureTriggerListeners(controller, deps.document, deps.window, targetSignal, mouseMoveController.signal);
    };
    if (!deps.subscribeConfig) {
        mountActiveListeners(signal);
        signal.addEventListener('abort', () => controller.invalidatePointerGesture(), {once: true});
        return controller.cancelAndResetHoverHotkeyState;
    }

    let listenerController: AbortController | null = null;
    const syncListeners = () => {
        const enabled = hasActiveHoverHotkey(deps.config);
        if (enabled && !listenerController) {
            listenerController = new AbortController();
            mountActiveListeners(listenerController.signal);
        } else if (!enabled && listenerController) {
            controller.invalidatePointerGesture();
            listenerController.abort();
            listenerController = null;
        }
    };
    syncListeners();

    const getGestureConfig = () => [deps.config.on, deps.config.hotkey, deps.config.customHotkey,
        deps.config.mouseHoverTranslationDelay, deps.isSiteDisabled()] as const;
    let gestureConfig = getGestureConfig();
    const unsubscribeConfig = deps.subscribeConfig(() => {
        const current = getGestureConfig();
        if (current.every((value, index) => value === gestureConfig[index])) return;
        gestureConfig = current;
        controller.cancelAndResetHoverHotkeyState();
        syncListeners();
    });
    signal.addEventListener('abort', () => {
        controller.invalidatePointerGesture();
        listenerController?.abort();
        listenerController = null;
        unsubscribeConfig();
    }, {once: true});
    return controller.cancelAndResetHoverHotkeyState;
}
