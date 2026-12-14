/**
 * @file src/features/selection-translation/domain/selectionGesture.ts
 *
 * 文件职责：判定网页鼠标/触控笔划词手势是否为有意的拖选，过滤双击、三击、Shift+点击与零位移误触，并识别纯键盘扩选按键。
 * 主要内容：导出 MIN_MOUSE_SELECTION_DRAG_PX、MIN_SHIFT_DRAG_PX、MULTI_CLICK_MAX_INTERVAL_MS、MULTI_CLICK_MAX_DISTANCE_PX、MOUSE_DOWN_CORRELATION_WINDOW_MS、createMouseSelectionGestureTracker、shouldAutoTriggerMouseSelection 与 isKeyboardSelectionKeydown。
 * 模块边界：纯状态机与手势判定模块，不访问 DOM、不注册事件监听器、不读写配置，也不触发翻译或渲染界面。
 */

export const MIN_MOUSE_SELECTION_DRAG_PX = 4;
export const MIN_SHIFT_DRAG_PX = 8;
export const MULTI_CLICK_MAX_INTERVAL_MS = 500;
export const MULTI_CLICK_MAX_DISTANCE_PX = 8;
export const MOUSE_DOWN_CORRELATION_WINDOW_MS = 50;

export interface MousePointerPoint {
    pointerId?: number;
    clientX?: number;
    clientY?: number;
    shiftKey?: boolean;
    ctrlKey?: boolean;
    altKey?: boolean;
    metaKey?: boolean;
}

export interface MouseDownDetailInput {
    detail?: number;
    clientX?: number;
    clientY?: number;
}

export interface MouseSelectionGesture {
    pointerId: number | null;
    startX: number;
    startY: number;
    hasCoordinates: boolean;
    maxTravel: number;
    shiftKey: boolean;
    ctrlKey: boolean;
    altKey: boolean;
    metaKey: boolean;
    multiClick: boolean;
    startedAt: number;
}

export interface MouseSelectionDecisionOptions {
    selectionShortcut: string;
}

export interface MouseSelectionGestureTracker {
    begin(event: MousePointerPoint, now: number): MouseSelectionGesture;
    noteMouseDown(event: MouseDownDetailInput, now: number): void;
    track(event: MousePointerPoint): void;
    finish(event: MousePointerPoint, options: MouseSelectionDecisionOptions, now: number): boolean;
    cancelActive(): void;
    reset(): void;
}

const KEYBOARD_SELECTION_KEYS = new Set([
    'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown',
    'Home', 'End', 'PageUp', 'PageDown',
]);

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function hasFiniteCoordinates(event: {clientX?: number; clientY?: number}): event is {clientX: number; clientY: number} {
    return isFiniteNumber(event.clientX) && isFiniteNumber(event.clientY);
}

function shortcutAllowsCtrl(selectionShortcut: string): boolean {
    return /(?:^|\+)(?:ctrl|control)(?:\+|$)/iu.test(selectionShortcut);
}

/** 仅允许真实键盘扩选组合刷新选区宽限，裸修饰键与普通按键不得放行异步 selectionchange。 */
export function isKeyboardSelectionKeydown(event: Pick<KeyboardEvent, 'key' | 'shiftKey'>): boolean {
    return Boolean(event.shiftKey && KEYBOARD_SELECTION_KEYS.has(event.key));
}

/**
 * 判定已结束的鼠标/触控笔手势是否应自动触发划词入口或翻译卡片：
 * - 拒绝双击/三击与无有效位移的点击；
 * - 拒绝非 Shift 快捷键模式下的 Shift+按下（浏览器会从旧光标扩展选区），并在 Shift 快捷键模式下要求更明确的拖选位移；
 * - 拒绝未匹配快捷键的 Ctrl/Meta 点击；放行达到拖选阈值的 Alt+拖选（用于选中链接内文字）。
 */
export function shouldAutoTriggerMouseSelection(
    gesture: MouseSelectionGesture,
    _releaseEvent: MousePointerPoint,
    options: MouseSelectionDecisionOptions,
): boolean {
    if (!gesture.hasCoordinates || gesture.multiClick || gesture.metaKey) return false;
    const shortcut = options.selectionShortcut;
    if (gesture.ctrlKey && !shortcutAllowsCtrl(shortcut)) return false;
    if (gesture.shiftKey) {
        return shortcut === 'Shift' && gesture.maxTravel >= MIN_SHIFT_DRAG_PX;
    }
    return gesture.maxTravel >= MIN_MOUSE_SELECTION_DRAG_PX;
}

/** 维护单文档内鼠标/触控笔划词手势状态，兼容 pointerdown 与 mousedown 的到达顺序。 */
export function createMouseSelectionGestureTracker(): MouseSelectionGestureTracker {
    let active: MouseSelectionGesture | null = null;
    let lastNonDragClick: {x: number; y: number; at: number} | null = null;
    let pendingMouseDown: {detail: number; x: number; y: number; hasCoordinates: boolean; at: number} | null = null;

    const updateTravel = (gesture: MouseSelectionGesture, event: MousePointerPoint): void => {
        if (gesture.pointerId !== null && isFiniteNumber(event.pointerId) && event.pointerId !== gesture.pointerId) return;
        if (!gesture.hasCoordinates || !hasFiniteCoordinates(event)) return;
        const distance = Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY);
        if (distance > gesture.maxTravel) gesture.maxTravel = distance;
    };

    return {
        begin(event, now) {
            const hasCoordinates = hasFiniteCoordinates(event);
            const startX = hasCoordinates ? event.clientX : 0;
            const startY = hasCoordinates ? event.clientY : 0;
            const pending = pendingMouseDown;
            pendingMouseDown = null;
            const correlatedPending = pending !== null
                && now - pending.at <= MOUSE_DOWN_CORRELATION_WINDOW_MS
                && (!hasCoordinates || !pending.hasCoordinates
                    || Math.hypot(startX - pending.x, startY - pending.y) <= MULTI_CLICK_MAX_DISTANCE_PX)
                ? pending
                : null;
            const multiClick = correlatedPending
                ? correlatedPending.detail >= 2
                : Boolean(
                    hasCoordinates
                    && lastNonDragClick
                    && now - lastNonDragClick.at <= MULTI_CLICK_MAX_INTERVAL_MS
                    && Math.hypot(startX - lastNonDragClick.x, startY - lastNonDragClick.y) <= MULTI_CLICK_MAX_DISTANCE_PX,
                );
            active = {
                pointerId: isFiniteNumber(event.pointerId) ? event.pointerId : null,
                startX,
                startY,
                hasCoordinates,
                maxTravel: 0,
                shiftKey: Boolean(event.shiftKey),
                ctrlKey: Boolean(event.ctrlKey),
                altKey: Boolean(event.altKey),
                metaKey: Boolean(event.metaKey),
                multiClick,
                startedAt: now,
            };
            return active;
        },
        noteMouseDown(event, now) {
            const detail = isFiniteNumber(event.detail) ? event.detail : 0;
            if (detail < 1) return;
            if (active && now - active.startedAt <= MOUSE_DOWN_CORRELATION_WINDOW_MS) {
                active.multiClick = detail >= 2;
                return;
            }
            const hasCoordinates = hasFiniteCoordinates(event);
            pendingMouseDown = {
                detail,
                x: hasCoordinates ? event.clientX : 0,
                y: hasCoordinates ? event.clientY : 0,
                hasCoordinates,
                at: now,
            };
        },
        track(event) {
            if (active) updateTravel(active, event);
        },
        finish(event, options, now) {
            const gesture = active;
            if (!gesture) return false;
            updateTravel(gesture, event);
            active = null;
            pendingMouseDown = null;
            const dragged = gesture.hasCoordinates && gesture.maxTravel >= MIN_MOUSE_SELECTION_DRAG_PX;
            lastNonDragClick = !dragged && gesture.hasCoordinates ? {x: gesture.startX, y: gesture.startY, at: now} : null;
            return shouldAutoTriggerMouseSelection(gesture, event, options);
        },
        cancelActive() {
            active = null;
        },
        reset() {
            active = null;
            pendingMouseDown = null;
            lastNonDragClick = null;
        },
    };
}
