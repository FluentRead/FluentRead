/**
 * @file src/features/selection-translation/domain/selectionGesture.ts
 *
 * 文件职责：判定网页鼠标/触控笔划词手势是否为有意的拖选（或显式开启时的非可编辑双击/三击选词），过滤默认双击/三击、Shift+点击、微小抖动与修饰键误触，并维护纯修饰键划词快捷键的干净轻点状态。
 * 主要内容：导出 MIN_MOUSE_SELECTION_DRAG_PX、MULTI_CLICK_MAX_INTERVAL_MS、MULTI_CLICK_MAX_DISTANCE_PX、MOUSE_DOWN_CORRELATION_WINDOW_MS、isPureModifierSelectionShortcut、createPendingModifierShortcutTracker、createMouseSelectionGestureTracker、shouldAutoTriggerMouseSelection、isKeyboardSelectionKeydown 与 isSameSelectionIdentity。
 * 模块边界：纯状态机与手势判定模块，不访问 DOM、不注册事件监听器、不读写配置，也不触发翻译或渲染界面。
 */

export const MIN_MOUSE_SELECTION_DRAG_PX = 10;
export const MULTI_CLICK_MAX_INTERVAL_MS = 500;
export const MULTI_CLICK_MAX_DISTANCE_PX = 8;
export const MOUSE_DOWN_CORRELATION_WINDOW_MS = 250;

export type PureModifierSelectionShortcut = 'Control' | 'Alt' | 'Shift';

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
    allowMultiClick?: boolean;
    isEditableTarget?: boolean;
}

export interface MouseSelectionGestureTracker {
    begin(event: MousePointerPoint, now: number): MouseSelectionGesture;
    noteMouseDown(event: MouseDownDetailInput, now: number): void;
    track(event: MousePointerPoint): void;
    finish(event: MousePointerPoint, options: MouseSelectionDecisionOptions, now: number): boolean;
    cancelActive(): void;
    reset(): void;
}

export interface ModifierKeyEventInput {
    key?: string;
    code?: string;
    ctrlKey?: boolean;
    altKey?: boolean;
    shiftKey?: boolean;
    metaKey?: boolean;
    repeat?: boolean;
    isComposing?: boolean;
}

export interface PendingModifierShortcutTracker {
    readonly held: boolean;
    noteKeyDown(event: ModifierKeyEventInput, shortcut: string): 'armed' | 'cancelled' | 'ignored';
    noteKeyUp(event: ModifierKeyEventInput, shortcut: string): boolean;
    cancel(): void;
}

const KEYBOARD_SELECTION_KEYS = new Set([
    'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown',
    'Home', 'End', 'PageUp', 'PageDown',
]);

const PURE_MODIFIER_DEFINITIONS: Readonly<Record<PureModifierSelectionShortcut, {key: string; prop: 'ctrlKey' | 'altKey' | 'shiftKey'}>> = {
    Control: {key: 'control', prop: 'ctrlKey'},
    Alt: {key: 'alt', prop: 'altKey'},
    Shift: {key: 'shift', prop: 'shiftKey'},
};

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function hasFiniteCoordinates(event: {clientX?: number; clientY?: number}): event is {clientX: number; clientY: number} {
    return isFiniteNumber(event.clientX) && isFiniteNumber(event.clientY);
}

function shortcutAllowsCtrl(selectionShortcut: string): boolean {
    return /(?:^|\+)(?:ctrl|control)(?:\+|$)/iu.test(selectionShortcut);
}

function shortcutAllowsShift(selectionShortcut: string): boolean {
    return /(?:^|\+)shift(?:\+|$)/iu.test(selectionShortcut);
}

export type SelectionGestureIdentity =
    | {
        kind: 'control';
        element: Element;
        start: number;
        end: number;
        value: string;
    }
    | {
        kind: 'range';
        startContainer: Node;
        startOffset: number;
        endContainer: Node;
        endOffset: number;
        nativeText: string;
    };

/** 比较两次划词手势的轻量选区身份（仅比较控件或 Range 端点与原文，不触发几何布局）。 */
export function isSameSelectionIdentity(
    left: SelectionGestureIdentity | null,
    right: SelectionGestureIdentity,
): boolean {
    if (!left || left.kind !== right.kind) return false;
    if (left.kind === 'control') {
        const other = right as Extract<SelectionGestureIdentity, {kind: 'control'}>;
        return left.element === other.element
            && left.start === other.start
            && left.end === other.end
            && left.value === other.value;
    }
    const other = right as Extract<SelectionGestureIdentity, {kind: 'range'}>;
    return left.startContainer === other.startContainer
        && left.startOffset === other.startOffset
        && left.endContainer === other.endContainer
        && left.endOffset === other.endOffset
        && left.nativeText === other.nativeText;
}

/** 仅允许真实键盘扩选组合刷新选区宽限，裸修饰键与普通按键不得放行异步 selectionchange。 */
export function isKeyboardSelectionKeydown(event: Pick<KeyboardEvent, 'key' | 'shiftKey'>): boolean {
    return Boolean(event.shiftKey && KEYBOARD_SELECTION_KEYS.has(event.key));
}

/** 判断配置好的划词快捷键是否为纯单修饰键（Control / Alt / Shift）。 */
export function isPureModifierSelectionShortcut(shortcut: string): shortcut is PureModifierSelectionShortcut {
    return shortcut === 'Control' || shortcut === 'Alt' || shortcut === 'Shift';
}

/**
 * 追踪纯修饰键划词快捷键的“干净轻点”手势：
 * - 仅在匹配纯修饰键的非重复 keydown 时进入待触发态，不立即抢占 Ctrl+C / Shift+Click / Alt+Tab；
 * - 期间出现任何额外按键、组合键或外部 cancel（指针按下、滚轮、失焦、菜单）立即作废；
 * - 仅当对应修饰键干净抬起时返回 true。
 */
export function createPendingModifierShortcutTracker(): PendingModifierShortcutTracker {
    let pending: {key: string; code: string; shortcut: PureModifierSelectionShortcut} | null = null;

    return {
        get held() {
            return pending !== null;
        },
        noteKeyDown(event, shortcut) {
            if (!isPureModifierSelectionShortcut(shortcut)) {
                pending = null;
                return 'ignored';
            }
            if (event.isComposing) {
                pending = null;
                return 'cancelled';
            }
            const definition = PURE_MODIFIER_DEFINITIONS[shortcut];
            const eventKey = typeof event.key === 'string' ? event.key.toLowerCase() : '';
            const exactModifier = eventKey === definition.key
                && Boolean(event[definition.prop])
                && (shortcut === 'Control' || !event.ctrlKey)
                && (shortcut === 'Alt' || !event.altKey)
                && (shortcut === 'Shift' || !event.shiftKey)
                && !event.metaKey;
            if (exactModifier) {
                if (event.repeat) return 'ignored';
                pending = {
                    key: definition.key,
                    code: typeof event.code === 'string' ? event.code : '',
                    shortcut,
                };
                return 'armed';
            }
            if (pending) {
                pending = null;
                return 'cancelled';
            }
            return 'ignored';
        },
        noteKeyUp(event, shortcut) {
            const current = pending;
            if (!current) return false;
            pending = null;
            const eventKey = typeof event.key === 'string' ? event.key.toLowerCase() : '';
            const eventCode = typeof event.code === 'string' ? event.code : '';
            return current.shortcut === shortcut
                && (current.code && eventCode ? current.code === eventCode : current.key === eventKey);
        },
        cancel() {
            pending = null;
        },
    };
}

/**
 * 判定已结束的鼠标/触控笔手势是否应自动触发划词入口或翻译卡片：
 * - 默认拒绝双击/三击；当显式开启 allowMultiClick 且目标非可编辑区域时，放行双击/三击并跳过拖选像素阈值；
 * - 拒绝小于拖选阈值的点击抖动；
 * - 拒绝按下时携带 Shift（浏览器会从旧光标扩展选区，即使在 Shift 快捷键模式下也拒绝），
 *   仅允许无 Shift 起手拖选后在松开时携带匹配的 Shift 快捷键；
 * - 拒绝按下或松开时携带 Meta 或未匹配快捷键的 Ctrl；放行达到拖选阈值的 Alt+拖选（用于选中链接内文字）。
 */
export function shouldAutoTriggerMouseSelection(
    gesture: MouseSelectionGesture,
    releaseEvent: MousePointerPoint,
    options: MouseSelectionDecisionOptions,
): boolean {
    if (!gesture.hasCoordinates || gesture.metaKey || releaseEvent.metaKey) return false;
    const shortcut = options.selectionShortcut;
    if ((gesture.ctrlKey || releaseEvent.ctrlKey) && !shortcutAllowsCtrl(shortcut)) return false;
    if (gesture.shiftKey) return false;
    if (releaseEvent.shiftKey && !shortcutAllowsShift(shortcut)) return false;
    if (gesture.multiClick) {
        return options.allowMultiClick === true && options.isEditableTarget !== true;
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
            const rapidRepeatClick = Boolean(
                hasCoordinates
                && lastNonDragClick
                && now - lastNonDragClick.at <= MULTI_CLICK_MAX_INTERVAL_MS
                && Math.hypot(startX - lastNonDragClick.x, startY - lastNonDragClick.y) <= MULTI_CLICK_MAX_DISTANCE_PX,
            );
            const multiClick = (correlatedPending?.detail ?? 0) >= 2 || rapidRepeatClick;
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
                if (detail >= 2) active.multiClick = true;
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
            if (gesture.pointerId !== null && isFiniteNumber(event.pointerId) && event.pointerId !== gesture.pointerId) return false;
            updateTravel(gesture, event);
            active = null;
            pendingMouseDown = null;
            const dragged = gesture.hasCoordinates && gesture.maxTravel >= MIN_MOUSE_SELECTION_DRAG_PX;
            lastNonDragClick = gesture.hasCoordinates && (!dragged || gesture.multiClick)
                ? {x: gesture.startX, y: gesture.startY, at: now}
                : null;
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
