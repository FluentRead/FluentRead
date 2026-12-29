/**
 * @file src/app/content/fullPagePointerGesture.ts
 * 文件职责：为全文翻译快捷键提供鼠标指针手势（鼠标双击空白处、鼠标中键单击、鼠标长按）的事件监听、防误触护栏与定时器生命周期清理。
 * 主要内容：导出 installFullPagePointerGesture；仅响应可信无修饰鼠标事件，自动排除输入场景、交互元素、链接、扩展自身 UI 与非空文字选区，并在移动超阈、松手、失焦、切页、路由变化与信号中止时清理长按计时器。
 * 模块边界：只做内容页指针手势判定与事件绑定，不读写配置存储、不实现翻译逻辑；手势配置解析与全文切换回调由 hotkeyRuntime.ts 注入。
 */
import type {PointerGestureShortcut} from '@/src/core/hotkey';

const FULL_PAGE_LONG_PRESS_DELAY_MS = 500;
const FULL_PAGE_LONG_PRESS_MOVE_THRESHOLD_PX = 10;
const POINTER_INTERACTIVE_SELECTOR = [
    '[data-fluent-read-ui]',
    'a[href]',
    'button',
    'input',
    'textarea',
    'select',
    'video',
    'audio',
    'summary',
    'label',
    '[role="button"]',
    '[role="link"]',
    '[role="menuitem"]',
    '[role="tab"]',
    '[role="textbox"]',
    '[role="searchbox"]',
    '[role="combobox"]',
    '[role="spinbutton"]',
    '[contenteditable=""]',
    '[contenteditable="true"]',
    '[contenteditable="plaintext-only"]',
].join(',');

function hasNonEmptySelection(): boolean {
    return Boolean(window.getSelection?.()?.toString().trim());
}

function hasPointerModifier(event: MouseEvent): boolean {
    return Boolean(event.ctrlKey || event.altKey || event.metaKey || event.shiftKey);
}

/** 指针手势仅审查当前点击路径，不因先前聚焦的输入框阻断空白区中键或长按，并放行 contenteditable="false" 只读容器。 */
function isBlockedPointerTarget(event: MouseEvent): boolean {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
    for (const node of path) {
        const element = node as Partial<HTMLElement> | null;
        if (!element || typeof element.matches !== 'function') continue;
        if (element.isContentEditable
            || element.id?.startsWith('fluent-read-')
            || element.matches(POINTER_INTERACTIVE_SELECTOR)) {
            return true;
        }
    }
    return false;
}

export interface FullPagePointerGestureOptions {
    signal: AbortSignal;
    getActiveGesture: () => PointerGestureShortcut | null;
    toggleFullPage: () => void;
}

/** 安装全文翻译鼠标手势监听并返回长按取消函数，随 AbortSignal 自动释放全部监听与定时器。 */
export function installFullPagePointerGesture(options: FullPagePointerGestureOptions): () => void {
    const {signal, getActiveGesture, toggleFullPage} = options;
    let longPressTimer: ReturnType<typeof setTimeout> | undefined;
    let longPressOrigin: {x: number; y: number} | null = null;

    const cancelLongPress = (): void => {
        if (longPressTimer !== undefined) {
            clearTimeout(longPressTimer);
            longPressTimer = undefined;
        }
        longPressOrigin = null;
    };

    document.addEventListener('dblclick', (event) => {
        if (!event.isTrusted || event.button !== 0 || hasPointerModifier(event)) return;
        if (getActiveGesture() !== 'DoubleClick' || isBlockedPointerTarget(event) || hasNonEmptySelection()) return;
        event.preventDefault();
        toggleFullPage();
    }, {signal, capture: true});

    document.addEventListener('mousedown', (event) => {
        if (!event.isTrusted || hasPointerModifier(event)) {
            cancelLongPress();
            return;
        }
        const gesture = getActiveGesture();
        if (gesture === 'MiddleClick' && event.button === 1) {
            if (isBlockedPointerTarget(event)) return;
            event.preventDefault();
            toggleFullPage();
            return;
        }
        if (gesture === 'LongPress' && event.button === 0) {
            cancelLongPress();
            if (isBlockedPointerTarget(event)) return;
            longPressOrigin = {x: event.clientX, y: event.clientY};
            longPressTimer = setTimeout(() => {
                cancelLongPress();
                if (!signal.aborted && getActiveGesture() === 'LongPress' && !hasNonEmptySelection()) {
                    toggleFullPage();
                }
            }, FULL_PAGE_LONG_PRESS_DELAY_MS);
        }
    }, {signal, capture: true});

    document.addEventListener('mousemove', (event) => {
        if (!longPressOrigin) return;
        if (Math.hypot(event.clientX - longPressOrigin.x, event.clientY - longPressOrigin.y) > FULL_PAGE_LONG_PRESS_MOVE_THRESHOLD_PX) {
            cancelLongPress();
        }
    }, {signal, capture: true, passive: true});

    document.addEventListener('mouseup', cancelLongPress, {signal, capture: true});
    // Chromium 会在同节点存在 wheel 监听时抑制 legacy mousewheel，导致 B 站全屏滚轮调音量失效（refs #424/#1252/#1840），因此改为绑定到 window。
    window.addEventListener('wheel', cancelLongPress, {signal, capture: true, passive: true});
    document.addEventListener('contextmenu', cancelLongPress, {signal, capture: true});
    document.addEventListener('pointercancel', cancelLongPress, {signal, capture: true});
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) cancelLongPress();
    }, {signal});
    document.addEventListener('fluentread-route-change', cancelLongPress, {signal});
    window.addEventListener('blur', cancelLongPress, {signal});
    signal.addEventListener('abort', cancelLongPress, {once: true});
    return cancelLongPress;
}
